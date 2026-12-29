import AgentMonitorBarCore
import AppKit
import Foundation
import Observation

@Observable
@MainActor
final class AppController {
    let settings: AppSettings
    private(set) var store: MonitorStore

    private var wakeObserver: NSObjectProtocol?
    private var started = false

    init(settings: AppSettings = AppSettings()) {
        self.settings = settings
        self.store = Self.makeStore(baseURL: settings.serverURL, showActiveIndicator: settings.showActiveIndicator)
    }

    func startIfNeeded() {
        guard !started else { return }
        started = true
        store.start()
        wakeObserver = NSWorkspace.shared.notificationCenter.addObserver(
            forName: NSWorkspace.didWakeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                await self?.store.handleWake()
            }
        }
    }

    func popoverDidOpen() async {
        startIfNeeded()
        await store.popoverDidOpen()
    }

    func refreshNow() async {
        await store.refreshNow()
    }

    func setShowActiveIndicator(_ enabled: Bool) {
        settings.showActiveIndicator = enabled
        store.showActiveIndicator = enabled
    }

    @discardableResult
    func applyServerURL(_ raw: String) async -> Bool {
        let previous = settings.serverURL
        guard settings.updateServerURL(raw) else {
            return false
        }
        guard settings.serverURL != previous else {
            return true
        }
        await reconnectStore()
        return true
    }

    func resetServerURL() async {
        let previous = settings.serverURL
        settings.resetServerURL()
        guard settings.serverURL != previous else { return }
        await reconnectStore()
    }

    private func reconnectStore() async {
        await store.stop()
        let next = Self.makeStore(
            baseURL: settings.serverURL,
            showActiveIndicator: settings.showActiveIndicator
        )
        store = next
        if started {
            next.start()
        }
    }

    private static func makeStore(baseURL: URL, showActiveIndicator: Bool) -> MonitorStore {
        let store = MonitorStore(
            api: URLSessionAPIClient(baseURL: baseURL),
            sse: URLSessionSSEClient(baseURL: baseURL)
        )
        store.showActiveIndicator = showActiveIndicator
        return store
    }
}
