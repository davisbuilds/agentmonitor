import AgentMonitorBarCore
import AppKit
import SwiftUI

struct PopoverView: View {
    let controller: AppController

    @Environment(\.openURL) private var openURL
    @State private var showSettings = false
    @State private var contentHeight: CGFloat = 440

    private var store: MonitorStore { controller.store }

    var body: some View {
        TimelineView(.periodic(from: .now, by: 30)) { timeline in
            let now = timeline.date
            VStack(spacing: 0) {
                headerView
                    .padding(.horizontal, 14)
                    .padding(.vertical, 12)

                Divider()
                    .overlay(InstrumentConsoleTheme.line)

                ScrollViewReader { scrollProxy in
                    ScrollView {
                        VStack(alignment: .leading, spacing: 14) {
                            if !store.notices.isEmpty || store.lastError != nil {
                                noticesView
                            }

                            QuotasSectionView(quotas: store.quotas, now: now)

                            SessionsSectionView(
                                rows: store.displaySessions,
                                activeCount: store.activeSessionCount,
                                maxVisible: controller.settings.maxVisibleSessions,
                                baseURL: controller.settings.serverURL,
                                now: now,
                                openURL: openURL
                            )

                            UsageSectionView(
                                usage: store.usage,
                                baseURL: controller.settings.serverURL,
                                openURL: openURL
                            )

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
                                contentHeight = newHeight
                            }
                        }
                    }
                    // WHY: MenuBarExtra(.window) sizes itself to ideal height, and ScrollView's ideal height is 0 without an explicit height.
                    .frame(height: min(max(contentHeight, 160), 540))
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
            }
            .frame(width: InstrumentConsoleTheme.popoverWidth)
            .background {
                ZStack {
                    VisualEffectBackdrop(material: .hudWindow, blendingMode: .behindWindow)
                    InstrumentConsoleTheme.glassTint
                }
            }
            .preferredColorScheme(.dark)
        }
        .onAppear {
            Task {
                await controller.popoverDidOpen()
            }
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
                ForEach(store.notices) { notice in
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
