import AgentMonitorBarCore
import AppKit
import SwiftUI

@MainActor
final class AppDelegate: NSObject, NSApplicationDelegate {
    let controller = AppController()
    private var statusBarController: StatusBarController?

    func applicationDidFinishLaunching(_ notification: Notification) {
        // WHY: Keep the process accessory-only even when launched directly via `swift run` without an Info.plist LSUIElement key.
        NSApplication.shared.setActivationPolicy(.accessory)
        controller.startIfNeeded()
        statusBarController = StatusBarController(controller: controller)
    }
}

@main
struct AgentMonitorBarApp: App {
    @NSApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate

    var body: some Scene {
        Settings {
            EmptyView()
        }
    }
}
