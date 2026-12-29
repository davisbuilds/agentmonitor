import AgentMonitorBarCore
import AppKit
import SwiftUI

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let controller = AppController()

    func applicationDidFinishLaunching(_ notification: Notification) {
        // WHY: Keep the process accessory-only even when launched directly via `swift run` without an Info.plist LSUIElement key.
        NSApplication.shared.setActivationPolicy(.accessory)
        controller.startIfNeeded()
    }
}

private struct MenuBarLabelView: View {
    let store: MonitorStore

    var body: some View {
        Image(nsImage: MenuBarIconRenderer.makeImage(attention: store.attention))
            .accessibilityLabel("AgentMonitor")
    }
}

@main
struct AgentMonitorBarApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        MenuBarExtra {
            PopoverView(controller: appDelegate.controller)
        } label: {
            MenuBarLabelView(store: appDelegate.controller.store)
        }
        .menuBarExtraStyle(.window)
    }
}
