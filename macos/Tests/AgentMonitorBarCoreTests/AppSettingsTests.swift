import AgentMonitorBarCore
import Foundation
import Testing

@Suite("AppSettings")
@MainActor
struct AppSettingsTests {
    private func makeDefaults() throws -> UserDefaults {
        let suite = "com.agentmonitor.tests.\(UUID().uuidString)"
        let defaults = try #require(UserDefaults(suiteName: suite))
        defaults.removePersistentDomain(forName: suite)
        return defaults
    }

    @Test("Validates http/https URLs with hosts and rejects malformed or unsupported schemes")
    func validatesServerURLs() {
        #expect(AppSettings.validateServerURL("http://127.0.0.1:3141")?.absoluteString == "http://127.0.0.1:3141")
        #expect(AppSettings.validateServerURL("  https://agentmonitor.localhost/  ")?.absoluteString == "https://agentmonitor.localhost")
        #expect(AppSettings.validateServerURL("ftp://127.0.0.1:3141") == nil)
        #expect(AppSettings.validateServerURL("not a url") == nil)
        #expect(AppSettings.validateServerURL("http://") == nil)
    }

    @Test("Persists server URL, active indicator preference, and clamped session limit")
    func persistsPreferences() throws {
        let defaults = try makeDefaults()
        let first = AppSettings(defaults: defaults, keyPrefix: "test.")

        #expect(first.serverURL == ServerDefaults.baseURL)
        #expect(first.showActiveIndicator == true)
        #expect(first.maxVisibleSessions == 6)

        #expect(first.updateServerURL("http://127.0.0.1:4141/") == true)
        #expect(first.updateServerURL("javascript:alert(1)") == false)
        first.showActiveIndicator = false
        first.maxVisibleSessions = 99

        let reloaded = AppSettings(defaults: defaults, keyPrefix: "test.")
        #expect(reloaded.serverURL.absoluteString == "http://127.0.0.1:4141")
        #expect(reloaded.showActiveIndicator == false)
        #expect(reloaded.maxVisibleSessions == 20)

        reloaded.resetServerURL()
        #expect(reloaded.serverURL == ServerDefaults.baseURL)
    }
}
