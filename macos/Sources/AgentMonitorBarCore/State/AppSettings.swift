import Foundation
import Observation

@Observable
@MainActor
public final class AppSettings {
    public private(set) var serverURL: URL

    public var showActiveIndicator: Bool {
        didSet {
            defaults.set(showActiveIndicator, forKey: showActiveKey)
        }
    }

    public var maxVisibleSessions: Int {
        didSet {
            let clamped = Self.clampSessionLimit(maxVisibleSessions)
            if clamped != maxVisibleSessions {
                maxVisibleSessions = clamped
                return
            }
            defaults.set(clamped, forKey: maxSessionsKey)
        }
    }

    private let defaults: UserDefaults
    private let serverURLKey: String
    private let showActiveKey: String
    private let maxSessionsKey: String

    public init(defaults: UserDefaults = .standard, keyPrefix: String = "AgentMonitorBar.") {
        self.defaults = defaults
        self.serverURLKey = "\(keyPrefix)serverURL"
        self.showActiveKey = "\(keyPrefix)showActiveIndicator"
        self.maxSessionsKey = "\(keyPrefix)maxVisibleSessions"

        if let saved = defaults.string(forKey: serverURLKey),
           let validated = Self.validateServerURL(saved) {
            self.serverURL = validated
        } else {
            self.serverURL = ServerDefaults.baseURL
        }

        if defaults.object(forKey: showActiveKey) != nil {
            self.showActiveIndicator = defaults.bool(forKey: showActiveKey)
        } else {
            self.showActiveIndicator = true
        }

        if defaults.object(forKey: maxSessionsKey) != nil {
            self.maxVisibleSessions = Self.clampSessionLimit(defaults.integer(forKey: maxSessionsKey))
        } else {
            self.maxVisibleSessions = 4
        }
    }

    public static func validateServerURL(_ raw: String) -> URL? {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        while trimmed.hasSuffix("/") {
            trimmed.removeLast()
        }
        guard !trimmed.isEmpty,
              let components = URLComponents(string: trimmed),
              let scheme = components.scheme?.lowercased(),
              scheme == "http" || scheme == "https",
              let host = components.host,
              !host.isEmpty,
              let url = components.url
        else {
            return nil
        }
        return url
    }

    @discardableResult
    public func updateServerURL(_ raw: String) -> Bool {
        guard let validated = Self.validateServerURL(raw) else {
            return false
        }
        serverURL = validated
        defaults.set(validated.absoluteString, forKey: serverURLKey)
        return true
    }

    public func resetServerURL() {
        serverURL = ServerDefaults.baseURL
        defaults.removeObject(forKey: serverURLKey)
    }

    private static func clampSessionLimit(_ value: Int) -> Int {
        min(max(value, 3), 20)
    }
}
