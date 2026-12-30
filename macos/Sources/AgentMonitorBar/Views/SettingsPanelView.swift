import AgentMonitorBarCore
import SwiftUI

struct SettingsPanelView: View {
    let controller: AppController

    @State private var urlDraft: String = ""
    @State private var urlError: String?
    @State private var launchAtLogin = LaunchAtLogin.isEnabled
    @State private var launchError: String?

    private var appBundleVersion: String? {
        Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String
    }

    private var versionLabel: String {
        Formatters.versionSummary(
            appVersion: appBundleVersion,
            serverVersion: controller.store.health?.version
        )
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 10) {
            HStack {
                Text("SETTINGS")
                    .font(.system(size: 11, weight: .semibold))
                    .tracking(0.8)
                    .foregroundStyle(InstrumentConsoleTheme.textFaint)

                Spacer()

                Text(versionLabel)
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundStyle(InstrumentConsoleTheme.textFaint)
                    .textSelection(.enabled)
                    .help("AgentMonitor version")
            }

            VStack(alignment: .leading, spacing: 6) {
                Text("Server URL")
                    .font(.system(size: 12))
                    .foregroundStyle(InstrumentConsoleTheme.textMuted)

                HStack(spacing: 6) {
                    TextField("http://127.0.0.1:3141", text: $urlDraft)
                        .textFieldStyle(.plain)
                        .font(.system(size: 12, design: .monospaced))
                        .foregroundStyle(InstrumentConsoleTheme.text)
                        .padding(.horizontal, 8)
                        .padding(.vertical, 5)
                        .background(InstrumentConsoleTheme.inputFill)
                        .clipShape(RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusSmall))
                        .overlay(
                            RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusSmall)
                                .stroke(InstrumentConsoleTheme.lineStrong, lineWidth: 1)
                        )
                        .onSubmit {
                            applyURL()
                        }

                    Button("Apply") {
                        applyURL()
                    }
                    .buttonStyle(.plain)
                    .font(.system(size: 12, weight: .medium))
                    .foregroundStyle(InstrumentConsoleTheme.canvas)
                    .padding(.horizontal, 10)
                    .padding(.vertical, 5)
                    .background(InstrumentConsoleTheme.accent)
                    .clipShape(RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusSmall))

                    if controller.settings.serverURL != ServerDefaults.baseURL {
                        Button("Reset") {
                            urlError = nil
                            Task {
                                await controller.resetServerURL()
                                urlDraft = controller.settings.serverURL.absoluteString
                            }
                        }
                        .buttonStyle(.plain)
                        .font(.system(size: 12))
                        .foregroundStyle(InstrumentConsoleTheme.textMuted)
                    }
                }

                if let urlError {
                    Text(urlError)
                        .font(.system(size: 11))
                        .foregroundStyle(InstrumentConsoleTheme.danger)
                }
            }

            Toggle(isOn: Binding(
                get: { controller.settings.showActiveIndicator },
                set: { controller.setShowActiveIndicator($0) }
            )) {
                Text("Show active session dot in menu bar")
                    .font(.system(size: 12))
                    .foregroundStyle(InstrumentConsoleTheme.text)
            }
            .toggleStyle(.switch)
            .controlSize(.small)

            VStack(alignment: .leading, spacing: 4) {
                Toggle(isOn: Binding(
                    get: { launchAtLogin },
                    set: { newValue in
                        do {
                            try LaunchAtLogin.setEnabled(newValue)
                            launchAtLogin = LaunchAtLogin.isEnabled
                            launchError = nil
                        } catch {
                            launchError = error.localizedDescription
                        }
                    }
                )) {
                    Text("Launch at Login")
                        .font(.system(size: 12))
                        .foregroundStyle(
                            LaunchAtLogin.isBundledApp
                                ? InstrumentConsoleTheme.text
                                : InstrumentConsoleTheme.textFaint
                        )
                }
                .toggleStyle(.switch)
                .controlSize(.small)
                .disabled(!LaunchAtLogin.isBundledApp)

                if !LaunchAtLogin.isBundledApp {
                    Text("Bundle as AgentMonitor.app to enable Launch at Login.")
                        .font(.system(size: 11))
                        .foregroundStyle(InstrumentConsoleTheme.textFaint)
                } else if let launchError {
                    Text(launchError)
                        .font(.system(size: 11))
                        .foregroundStyle(InstrumentConsoleTheme.danger)
                }
            }
        }
        .padding(12)
        .background(InstrumentConsoleTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusLarge))
        .overlay(
            RoundedRectangle(cornerRadius: InstrumentConsoleTheme.radiusLarge)
                .stroke(InstrumentConsoleTheme.line, lineWidth: 1)
        )
        .onAppear {
            urlDraft = controller.settings.serverURL.absoluteString
            launchAtLogin = LaunchAtLogin.isEnabled
        }
    }

    private func applyURL() {
        Task {
            let ok = await controller.applyServerURL(urlDraft)
            if ok {
                urlError = nil
                urlDraft = controller.settings.serverURL.absoluteString
            } else {
                urlError = "Enter a valid http:// or https:// URL"
            }
        }
    }
}
