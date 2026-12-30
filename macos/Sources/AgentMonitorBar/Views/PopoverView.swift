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
    @State private var headerHeight: CGFloat = 56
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
                    .zIndex(1)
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

            VStack(alignment: .leading, spacing: 1) {
                Text("AgentMonitor")
                    .font(.system(size: 13.5, weight: .semibold))
                    .foregroundStyle(InstrumentConsoleTheme.text)

                HStack(spacing: 5) {
                    Circle()
                        .fill(InstrumentConsoleTheme.connectionColor(store.connectionState))
                        .frame(width: 6, height: 6)
                    Text(connectionLabel)
                        .font(.system(size: 11))
                        .foregroundStyle(InstrumentConsoleTheme.textMuted)
                }
            }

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
            if store.isRefreshing {
                Text("Refreshing…")
                    .font(.system(size: 11.5))
                    .foregroundStyle(InstrumentConsoleTheme.textMuted)
            } else if let updated = store.lastUpdatedAt {
                Text("Updated \(relativeSince(updated, now: now))")
                    .font(.system(size: 11.5))
                    .foregroundStyle(InstrumentConsoleTheme.textFaint)
            } else {
                Text("Waiting for server")
                    .font(.system(size: 11.5))
                    .foregroundStyle(InstrumentConsoleTheme.textFaint)
            }

            Spacer()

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
                .help(harnessNotice.summary)
                .accessibilityLabel(harnessNotice.summary)
                .onHover { hovering in
                    isHoveringHarnessNotice = hovering
                }
                .onDisappear {
                    isHoveringHarnessNotice = false
                }
                .overlay(alignment: .topTrailing) {
                    if isHoveringHarnessNotice {
                        Text(harnessNotice.summary)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundStyle(InstrumentConsoleTheme.warn)
                            .fixedSize()
                            .padding(.horizontal, 8)
                            .padding(.vertical, 5)
                            .background(InstrumentConsoleTheme.canvas.opacity(0.96))
                            .clipShape(RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusSmall))
                            .overlay(
                                RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusSmall)
                                    .stroke(InstrumentConsoleTheme.warn.opacity(0.5), lineWidth: 1)
                            )
                            .shadow(color: .black.opacity(0.45), radius: 6, y: 2)
                            .offset(y: -30)
                            .allowsHitTesting(false)
                    }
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

    private var connectionLabel: String {
        switch store.connectionState {
        case .connected: "Connected"
        case .connecting: "Connecting…"
        case .reconnecting: "Reconnecting…"
        case .disconnected: "Offline"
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
