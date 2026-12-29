import AgentMonitorBarCore
import SwiftUI

enum InstrumentConsoleTheme {
    static let canvas = Color(red: 0.0318, green: 0.0452, blue: 0.0599)
    static let surface = Color(red: 0.0619, green: 0.0795, blue: 0.0983)
    static let surface2 = Color(red: 0.0942, green: 0.1158, blue: 0.1387)
    static let line = Color(red: 0.1622, green: 0.1819, blue: 0.2029)
    static let lineStrong = Color(red: 0.2418, green: 0.2627, blue: 0.2850)

    static let text = Color(red: 0.9475, green: 0.9475, blue: 0.9475)
    static let textMuted = Color(red: 0.7007, green: 0.7214, blue: 0.7437)
    static let textFaint = Color(red: 0.5087, green: 0.5283, blue: 0.5493)

    static let accent = Color(red: 0.0000, green: 0.6713, blue: 0.9310)
    static let accentStrong = Color(red: 0.0000, green: 0.5736, blue: 0.8641)
    static let ok = Color(red: 0.2622, green: 0.7510, blue: 0.4781)
    static let warn = Color(red: 0.9053, green: 0.7129, blue: 0.2615)
    static let danger = Color(red: 0.9436, green: 0.3038, blue: 0.2990)

    static let claude = Color(red: 0.9260, green: 0.6537, blue: 0.3759)
    static let codex = Color(red: 0.7007, green: 0.7214, blue: 0.7437)
    static let antigravity = Color(red: 0.6424, green: 0.5862, blue: 0.9414)

    static let popoverWidth: CGFloat = 380
    static let radiusSmall: CGFloat = 6
    static let radiusLarge: CGFloat = 10

    static func providerColor(_ provider: QuotaProvider) -> Color {
        switch provider {
        case .claude: claude
        case .codex: codex
        case .antigravity: antigravity
        case .unknown: accent
        }
    }

    static func agentColor(_ agentType: String) -> Color {
        switch agentType {
        case "claude", "claude_code": claude
        case "codex": codex
        case "antigravity": antigravity
        default: accent
        }
    }

    static func quotaToneColor(_ tone: QuotaTone) -> Color {
        switch tone {
        case .ok: ok
        case .warn: warn
        case .danger: danger
        }
    }

    static func statusColor(_ status: SessionStatus) -> Color {
        switch status {
        case .active: ok
        case .idle: warn
        case .ended, .unknown: lineStrong
        }
    }

    static func connectionColor(_ state: ConnectionState) -> Color {
        switch state {
        case .connected: ok
        case .connecting, .reconnecting: warn
        case .disconnected: danger
        }
    }
}
