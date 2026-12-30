import AgentMonitorBarCore
import AppKit
import SwiftUI

struct PopoverView: View {
    let controller: AppController
    let layoutState: PanelLayoutState
    let openURL: (URL) -> Void
    let onPreferredHeightChange: (CGFloat) -> Void

    @State private var showSettings = false
    @State private var isHoveringHarnessNotice = false
    @State private var scrollContentHeight: CGFloat = 340
    @State private var headerHeight: CGFloat = 46
    @State private var footerHeight: CGFloat = 44

    private var store: MonitorStore { controller.store }
    private var maxScrollHeight: CGFloat {
        max(80, min(540, layoutState.maxPanelHeight - headerHeight - footerHeight - 2))
    }
    private var bannerNotices: [MenuBarNotice] {
        store.notices.filter { $0.kind != .harnessDrift }
    }
    private var harnessDriftNotice: MenuBarNotice? {
        store.notices.first { $0.kind == .harnessDrift }
    }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { timeline in
            let now = timeline.date
            VStack(spacing: 0) {
                headerView
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)
                    .focusEffectDisabled()
                    .onGeometryChange(for: CGFloat.self) { proxy in
                        proxy.size.height
                    } action: { newHeight in
                        if newHeight > 0 {
                            headerHeight = newHeight
                        }
                    }

                Divider()
                    .overlay(InstrumentConsoleTheme.line)

                ScrollViewReader { scrollProxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 14) {
                            if !bannerNotices.isEmpty || store.lastError != nil {
                                noticesView
                                    .focusEffectDisabled()
                            }

                            QuotasSectionView(quotas: store.quotas, now: now)
                                .focusEffectDisabled()

                            SessionsSectionView(
                                rows: store.displaySessions,
                                maxVisible: controller.settings.maxVisibleSessions,
                                baseURL: controller.settings.serverURL,
                                now: now,
                                openURL: openURL
                            )
                            .focusEffectDisabled()

                            UsageSectionView(
                                usage: store.usage,
                                baseURL: controller.settings.serverURL,
                                openURL: openURL
                            )
                            .focusEffectDisabled()

                            if showSettings {
                                SettingsPanelView(controller: controller)
                                    .id("settings")
                            }
                        }
                        .padding(14)
                        .onGeometryChange(for: CGFloat.self) { proxy in
                            proxy.size.height
                        } action: { newHeight in
                            if newHeight > 0 {
                                scrollContentHeight = newHeight
                            }
                        }
                    }
                    .frame(height: min(max(scrollContentHeight, min(160, maxScrollHeight)), maxScrollHeight))
                    .onChange(of: showSettings) { _, isShowing in
                        guard isShowing else { return }
                        Task { @MainActor in
                            await Task.yield()
                            withAnimation(.easeOut(duration: 0.14)) {
                                scrollProxy.scrollTo("settings", anchor: .bottom)
                            }
                        }
                    }
                }

                Divider()
                    .overlay(InstrumentConsoleTheme.line)

                footerView(now: now)
                    .padding(.horizontal, 14)
                    .padding(.vertical, 9)
                    .focusEffectDisabled()
                    .onGeometryChange(for: CGFloat.self) { proxy in
                        proxy.size.height
                    } action: { newHeight in
                        if newHeight > 0 {
                            footerHeight = newHeight
                        }
                    }
            }
            .frame(width: InstrumentConsoleTheme.popoverWidth)
            .fixedSize(horizontal: false, vertical: true)
            .onGeometryChange(for: CGFloat.self) { proxy in
                proxy.size.height
            } action: { newHeight in
                if newHeight > 0 {
                    onPreferredHeightChange(newHeight)
                }
            }
            .preferredColorScheme(.dark)
        }
    }

    private var headerView: some View {
        HStack(spacing: 10) {
            AmonMarkView(size: 20)

            Text("AgentMonitor")
                .font(.system(size: 13.5, weight: .semibold))
                .foregroundStyle(InstrumentConsoleTheme.text)

            Spacer()

            Button {
                openURL(DeepLinks.consoleURL(baseURL: controller.settings.serverURL))
            } label: {
                HStack(spacing: 4) {
                    Text("Console")
                    Image(systemName: "arrow.up.right")
                        .font(.system(size: 9.5, weight: .semibold))
                }
                .font(.system(size: 12, weight: .medium))
                .foregroundStyle(InstrumentConsoleTheme.text)
                .padding(.horizontal, 9)
                .padding(.vertical, 5)
                .background(InstrumentConsoleTheme.surface)
                .clipShape(RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusSmall))
                .overlay(
                    RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusSmall)
                        .stroke(InstrumentConsoleTheme.lineStrong, lineWidth: 1)
                )
            }
            .buttonStyle(.plain)
        }
    }

    private var noticesView: some View {
        Button {
            openURL(DeepLinks.consoleURL(baseURL: controller.settings.serverURL))
        } label: {
            VStack(alignment: .leading, spacing: 4) {
                if let error = store.lastError {
                    HStack(spacing: 6) {
                        Circle()
                            .fill(InstrumentConsoleTheme.danger)
                            .frame(width: 6, height: 6)
                        Text("Server unreachable (\(error))")
                            .font(.system(size: 12))
                            .foregroundStyle(InstrumentConsoleTheme.danger)
                            .lineLimit(2)
                    }
                }
                ForEach(bannerNotices) { notice in
                    HStack(spacing: 6) {
                        Circle()
                            .fill(InstrumentConsoleTheme.warn)
                            .frame(width: 6, height: 6)
                        Text(notice.summary)
                            .font(.system(size: 12))
                            .foregroundStyle(InstrumentConsoleTheme.warn)
                            .lineLimit(2)
                    }
                }
            }
            .frame(maxWidth: .infinity, alignment: .leading)
            .padding(.horizontal, 12)
            .padding(.vertical, 9)
            .background(InstrumentConsoleTheme.surface)
            .clipShape(RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusLarge))
            .overlay(
                RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusLarge)
                    .stroke(
                        store.lastError != nil ? InstrumentConsoleTheme.danger.opacity(0.6) : InstrumentConsoleTheme.warn.opacity(0.5),
                        lineWidth: 1
                    )
            )
            .contentShape(Rectangle())
        }
        .buttonStyle(.plain)
    }

    private func footerView(now: Date) -> some View {
        HStack(spacing: 10) {
            if isHoveringHarnessNotice, let harnessNotice = harnessDriftNotice {
                HStack(spacing: 6) {
                    Circle()
                        .fill(InstrumentConsoleTheme.warn)
                        .frame(width: 5.5, height: 5.5)
                    Text(harnessNotice.summary)
                        .font(.system(size: 11.5))
                        .foregroundStyle(InstrumentConsoleTheme.textMuted)
                        .lineLimit(1)
                }
            } else {
                HStack(spacing: 6) {
                    Circle()
                        .fill(InstrumentConsoleTheme.connectionColor(store.connectionState))
                        .frame(width: 5.5, height: 5.5)
                        .opacity(store.connectionState == .connected ? 0.75 : 1.0)
                    Text(footerStatusText(now: now))
                        .font(.system(size: 11.5))
                        .foregroundStyle(footerStatusColor)
                        .lineLimit(1)
                }
            }

            Spacer(minLength: 4)

            if let harnessNotice = harnessDriftNotice {
                Button {
                    openURL(DeepLinks.consoleURL(baseURL: controller.settings.serverURL))
                } label: {
                    ZStack {
                        if isHoveringHarnessNotice {
                            Circle()
                                .fill(InstrumentConsoleTheme.warn.opacity(0.18))
                                .frame(width: 20, height: 20)
                        }
                        Circle()
                            .fill(InstrumentConsoleTheme.warn)
                            .frame(width: 7, height: 7)
                    }
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
                }
                .buttonStyle(.plain)
                .accessibilityLabel(harnessNotice.summary)
                .onHover { hovering in
                    isHoveringHarnessNotice = hovering
                }
                .onDisappear {
                    isHoveringHarnessNotice = false
                }
            }

            Button {
                Task {
                    await controller.refreshNow()
                }
            } label: {
                Image(systemName: "arrow.clockwise")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(InstrumentConsoleTheme.textMuted)
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Refresh now")
            .disabled(store.isRefreshing)

            Button {
                showSettings.toggle()
            } label: {
                Image(systemName: "gearshape")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(showSettings ? InstrumentConsoleTheme.accent : InstrumentConsoleTheme.textMuted)
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Settings")

            Button {
                NSApplication.shared.terminate(nil)
            } label: {
                Image(systemName: "power")
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(InstrumentConsoleTheme.textMuted)
                    .frame(width: 24, height: 24)
                    .contentShape(Rectangle())
            }
            .buttonStyle(.plain)
            .help("Quit AgentMonitor")
        }
    }

    private func footerStatusText(now: Date) -> String {
        if store.isRefreshing {
            return "Refreshing…"
        }
        switch store.connectionState {
        case .disconnected:
            return "Offline"
        case .reconnecting:
            return "Reconnecting…"
        case .connecting where store.lastUpdatedAt == nil:
            return "Connecting…"
        case .connected, .connecting:
            if let updated = store.lastUpdatedAt {
                return "Updated \(relativeSince(updated, now: now))"
            }
            return "Waiting for server"
        }
    }

    private var footerStatusColor: Color {
        if store.isRefreshing {
            return InstrumentConsoleTheme.textMuted
        }
        switch store.connectionState {
        case .disconnected:
            return InstrumentConsoleTheme.danger
        case .reconnecting:
            return InstrumentConsoleTheme.warn
        case .connecting where store.lastUpdatedAt == nil:
            return InstrumentConsoleTheme.textMuted
        case .connected, .connecting:
            return InstrumentConsoleTheme.textFaint
        }
    }

    private func relativeSince(_ date: Date, now: Date) -> String {
        let seconds = max(0, Int(floor(now.timeIntervalSince(date))))
        if seconds < 5 { return "just now" }
        if seconds < 60 { return "\(seconds)s ago" }
        let minutes = seconds / 60
        if minutes < 60 { return "\(minutes)m ago" }
        return "\(minutes / 60)h ago"
    }
}
