import AgentMonitorBarCore
import AppKit
import Observation
import SwiftUI

private final class MenuBarPanel: NSPanel {
    var onCancel: (() -> Void)?

    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }

    override func cancelOperation(_ sender: Any?) {
        onCancel?()
    }
}

@Observable
@MainActor
final class PanelLayoutState {
    var maxPanelHeight: CGFloat = 680
}

@MainActor
final class StatusBarController: NSObject, NSWindowDelegate {
    private let controller: AppController
    private let layoutState = PanelLayoutState()
    private let statusItem: NSStatusItem
    private let panel: MenuBarPanel
    private var hostingView: NSHostingView<PopoverView>?
    nonisolated(unsafe) private var globalClickMonitor: Any?
    private var anchorX: CGFloat = 0
    private var anchorTopY: CGFloat = 0
    private var currentPanelHeight: CGFloat = 430
    private var lastResignCloseAt: TimeInterval = 0

    deinit {
        if let monitor = globalClickMonitor {
            NSEvent.removeMonitor(monitor)
        }
    }

    init(controller: AppController) {
        self.controller = controller
        self.statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        self.panel = MenuBarPanel(
            contentRect: NSRect(x: 0, y: 0, width: InstrumentConsoleTheme.popoverWidth, height: 430),
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        super.init()

        configureStatusItem()
        configurePanel()
        observeAttention()
    }

    private func configureStatusItem() {
        guard let button = statusItem.button else { return }
        button.image = MenuBarIconRenderer.makeImage(attention: controller.store.attention)
        button.setAccessibilityLabel("AgentMonitor")
        button.target = self
        button.action = #selector(togglePanel(_:))
    }

    private func configurePanel() {
        panel.isFloatingPanel = true
        panel.level = .statusBar
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.hidesOnDeactivate = false
        panel.appearance = NSAppearance(named: .darkAqua)
        panel.delegate = self
        panel.onCancel = { [weak self] in
            self?.closePanel()
        }

        let rootView = PopoverView(
            controller: controller,
            layoutState: layoutState,
            openURL: { [weak self] url in
                self?.closePanel()
                NSWorkspace.shared.open(url)
            },
            onPreferredHeightChange: { [weak self] height in
                self?.updatePanelHeight(height)
            }
        )
        let hostingView = NSHostingView(rootView: rootView)
        hostingView.wantsLayer = true
        hostingView.layer?.backgroundColor = NSColor.clear.cgColor
        hostingView.autoresizingMask = [.width, .height]
        self.hostingView = hostingView

        // WHY: Use a custom top-anchored Liquid Glass panel instead of MenuBarExtra(.window) or
        // NSPopover so the menu matches macOS's arrowless glass panels and keeps frame.maxY pinned
        // directly beneath the menu bar when content expands or collapses.
        if #available(macOS 26.0, *) {
            let glassView = NSGlassEffectView(frame: panel.contentRect(forFrameRect: panel.frame))
            glassView.style = .regular
            glassView.cornerRadius = InstrumentConsoleTheme.panelCornerRadius
            glassView.autoresizingMask = [.width, .height]
            glassView.contentView = hostingView
            panel.contentView = glassView
        } else {
            let effectView = NSVisualEffectView(frame: panel.contentRect(forFrameRect: panel.frame))
            effectView.material = .menu
            effectView.blendingMode = .behindWindow
            effectView.state = .active
            effectView.wantsLayer = true
            effectView.layer?.cornerRadius = InstrumentConsoleTheme.panelCornerRadius
            effectView.layer?.masksToBounds = true
            effectView.autoresizingMask = [.width, .height]
            hostingView.frame = effectView.bounds
            effectView.addSubview(hostingView)
            panel.contentView = effectView
        }
    }

    private func observeAttention() {
        let attention = withObservationTracking {
            controller.store.attention
        } onChange: { [weak self] in
            Task { @MainActor [weak self] in
                self?.observeAttention()
            }
        }
        statusItem.button?.image = MenuBarIconRenderer.makeImage(attention: attention)
    }

    @objc private func togglePanel(_ sender: AnyObject?) {
        if panel.isVisible {
            closePanel()
            return
        }
        if ProcessInfo.processInfo.systemUptime - lastResignCloseAt < 0.2 {
            return
        }
        openPanel()
    }

    private func openPanel() {
        guard let button = statusItem.button, let buttonWindow = button.window else { return }

        let buttonInWindow = button.convert(button.bounds, to: nil)
        let buttonOnScreen = buttonWindow.convertToScreen(buttonInWindow)
        let screen = buttonWindow.screen ?? NSScreen.main
        let visible = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)

        anchorTopY = min(buttonOnScreen.minY - 6, visible.maxY - 4)
        let availableHeight = max(200, min(680, floor(anchorTopY - visible.minY - 8)))
        layoutState.maxPanelHeight = availableHeight
        if let measured = hostingView?.fittingSize.height, measured > 0 {
            currentPanelHeight = max(200, min(ceil(measured), availableHeight))
        } else {
            currentPanelHeight = max(200, min(currentPanelHeight, availableHeight))
        }
        let width = InstrumentConsoleTheme.popoverWidth
        let height = currentPanelHeight
        let idealX = buttonOnScreen.midX - (width / 2)
        anchorX = min(max(idealX, visible.minX + 8), visible.maxX - width - 8)

        panel.setFrame(
            NSRect(x: anchorX, y: anchorTopY - height, width: width, height: height),
            display: true
        )
        NSApp.activate(ignoringOtherApps: true)
        panel.makeKeyAndOrderFront(nil)
        // WHY: Clear initial first responder so the top-right Console button does not open with a focus ring.
        panel.makeFirstResponder(nil)
        button.highlight(true)

        installGlobalClickMonitor()
        Task { @MainActor [weak self] in
            await self?.controller.popoverDidOpen()
        }
    }

    private func closePanel() {
        removeGlobalClickMonitor()
        panel.orderOut(nil)
        statusItem.button?.highlight(false)
    }

    private func updatePanelHeight(_ newHeight: CGFloat) {
        let clamped = max(200, min(ceil(newHeight), layoutState.maxPanelHeight))
        guard abs(clamped - currentPanelHeight) > 0.5 else { return }
        currentPanelHeight = clamped
        guard panel.isVisible else { return }
        panel.setFrame(
            NSRect(
                x: anchorX,
                y: anchorTopY - clamped,
                width: InstrumentConsoleTheme.popoverWidth,
                height: clamped
            ),
            display: true,
            animate: false
        )
    }

    private func installGlobalClickMonitor() {
        removeGlobalClickMonitor()
        globalClickMonitor = NSEvent.addGlobalMonitorForEvents(
            matching: [.leftMouseDown, .rightMouseDown]
        ) { [weak self] _ in
            Task { @MainActor [weak self] in
                self?.closePanel()
            }
        }
    }

    private func removeGlobalClickMonitor() {
        if let monitor = globalClickMonitor {
            NSEvent.removeMonitor(monitor)
            globalClickMonitor = nil
        }
    }

    func windowDidResignKey(_ notification: Notification) {
        guard panel.isVisible else { return }
        lastResignCloseAt = ProcessInfo.processInfo.systemUptime
        closePanel()
    }
}
