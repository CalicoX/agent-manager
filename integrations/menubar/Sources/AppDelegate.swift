import AppKit
import Darwin
import Foundation
import SwiftUI

final class FloatingMenuPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

final class AppDelegate: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private var statusItem: NSStatusItem!
    private var panel: FloatingMenuPanel!
    private let store = AgentManagerStore()
    private let hotKeyManager = GlobalHotKeyManager()
    private var outsideClickMonitor: Any?
    private var keyMonitor: Any?
    private var mouseUpMonitor: Any?
    private var currentPanelHeight: CGFloat = AMTheme.panelDefaultHeight
    private var lastClickPoint: NSPoint?
    private var panelShowGeneration: Int = 0

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            button.title = ""
            applyStatusIcon(symbolName: "bolt.fill", tooltip: "Agent Manager")
            button.action = #selector(handleStatusButtonClick(_:))
            button.target = self
            button.sendAction(on: [.leftMouseUp, .rightMouseUp])
        }

        setupFloatingPanel()

        store.onStatusBarUpdate = { [weak self] symbolName, tooltip in
            DispatchQueue.main.async {
                self?.applyStatusIcon(symbolName: symbolName, tooltip: tooltip)
            }
        }
        store.onHotkeysChanged = { [weak self] hotkeys in
            self?.hotKeyManager.apply(
                toggleSpec: hotkeys?.togglePanel,
                switchSpec: hotkeys?.switchAntigravity
            )
        }
        store.onDesiredHeightChanged = { [weak self] desiredHeight in
            DispatchQueue.main.async {
                self?.resizePanel(to: desiredHeight)
            }
        }
        hotKeyManager.onTogglePanel = { [weak self] in
            self?.togglePanel(nil)
        }
        hotKeyManager.onSwitchAntigravity = { [weak self] in
            self?.store.toggleNext(agentId: "antigravity")
        }
        store.startAutoRefresh()

        outsideClickMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown]) { [weak self] _ in
            if let p = self?.panel, p.isVisible {
                self?.hidePanel()
            }
        }

        // Handle Esc to close panel + custom hotkey recording
        keyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            guard let self else { return event }
            if let target = self.store.recordingHotkeyTarget {
                if event.keyCode == 53 {
                    self.store.recordingHotkeyTarget = nil
                    return nil
                }
                if let spec = GlobalHotKeyManager.spec(from: event) {
                    self.store.recordingHotkeyTarget = nil
                    if target == "toggle" {
                        self.store.setHotkeyToggle(spec)
                    } else if target == "switch" {
                        self.store.setHotkeySwitch(spec)
                    }
                    return nil
                }
                return nil
            }
            if event.keyCode == 53, self.panel.isVisible {
                self.hidePanel()
                return nil
            }
            return event
        }

        // Safety cleanup: clear drag state if drag ends outside drop delegates
        mouseUpMonitor = NSEvent.addGlobalMonitorForEvents(matching: .leftMouseUp) { [weak self] _ in
            DispatchQueue.main.async {
                self?.store.cancelDraggingAgent()
            }
        }

        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(handleExternalOpenRequest),
            name: openPopoverNotification,
            object: nil
        )
    }

    private func setupFloatingPanel() {
        let rect = NSRect(x: 0, y: 0, width: AMTheme.panelWidth, height: currentPanelHeight)
        let p = FloatingMenuPanel(
            contentRect: rect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.level = .statusBar
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = true
        p.hidesOnDeactivate = false
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .transient]

        let vibrancy = NSVisualEffectView(frame: rect)
        vibrancy.material = .popover
        vibrancy.blendingMode = .behindWindow
        vibrancy.state = .active
        vibrancy.wantsLayer = true
        vibrancy.layer?.cornerRadius = AMTheme.panelRadius
        vibrancy.layer?.masksToBounds = true
        vibrancy.layer?.borderWidth = 0

        let hosting = NSHostingController(rootView: PopoverRootView(store: store))
        hosting.sizingOptions = []
        hosting.view.frame = vibrancy.bounds
        hosting.view.autoresizingMask = [.width, .height]
        vibrancy.addSubview(hosting.view)

        p.contentView = vibrancy
        panel = p
    }

    func applicationWillTerminate(_ notification: Notification) {
        hotKeyManager.unregisterAll()
        DistributedNotificationCenter.default().removeObserver(self)
        if let monitor = outsideClickMonitor { NSEvent.removeMonitor(monitor) }
        if let monitor = keyMonitor { NSEvent.removeMonitor(monitor) }
        if let monitor = mouseUpMonitor { NSEvent.removeMonitor(monitor) }
        if singleInstanceLockFd >= 0 {
            flock(singleInstanceLockFd, LOCK_UN)
            close(singleInstanceLockFd)
            singleInstanceLockFd = -1
        }
    }

    private func applyStatusIcon(symbolName: String, tooltip: String) {
        guard let button = statusItem.button else { return }
        button.title = ""
        let config = NSImage.SymbolConfiguration(pointSize: 14, weight: .semibold)
        let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: "Agent Manager")?.withSymbolConfiguration(config)
            ?? NSImage(systemSymbolName: "bolt.fill", accessibilityDescription: "Agent Manager")?.withSymbolConfiguration(config)
        if let img {
            img.isTemplate = true
            button.image = img
        } else {
            button.title = "⚡"
        }
        button.toolTip = tooltip
    }

    @objc private func handleStatusButtonClick(_ sender: NSStatusBarButton) {
        if let event = NSApp.currentEvent, event.type == .rightMouseUp {
            if panel.isVisible { hidePanel() }
            showContextMenu(from: sender)
            return
        }
        togglePanel(sender)
    }

    private func showContextMenu(from button: NSStatusBarButton) {
        let menu = NSMenu()
        menu.delegate = self

        let openItem = NSMenuItem(title: "打开 Agent Manager 面板", action: #selector(menuOpenPanel), keyEquivalent: "")
        openItem.target = self
        menu.addItem(openItem)

        let refreshItem = NSMenuItem(title: "立即刷新配额与用量", action: #selector(menuRefresh), keyEquivalent: "r")
        refreshItem.target = self
        menu.addItem(refreshItem)

        let multiAgents = store.orderedInstalledAgents.filter { ($0.profiles ?? $0.accountQuotas ?? []).count >= 2 }
        if !multiAgents.isEmpty {
            menu.addItem(.separator())
            let header = NSMenuItem(title: "快捷切换账号", action: nil, keyEquivalent: "")
            header.isEnabled = false
            menu.addItem(header)

            for agent in multiAgents {
                let profiles = agent.profiles ?? agent.accountQuotas ?? []
                let sub = NSMenu()
                if let best = store.bestSwitchTarget(for: agent) {
                    let smartItem = NSMenuItem(
                        title: "★ 智能切到 \(best.alias)（剩余 \(Int(best.remaining))%）",
                        action: #selector(menuSwitchBest(_:)),
                        keyEquivalent: ""
                    )
                    smartItem.target = self
                    smartItem.representedObject = agent.id
                    sub.addItem(smartItem)
                    sub.addItem(.separator())
                }
                for profile in profiles {
                    let suffix = profile.isActive ? "（当前）" : ""
                    let item = NSMenuItem(
                        title: "\(profile.alias)\(suffix)",
                        action: #selector(menuSwitchSpecific(_:)),
                        keyEquivalent: ""
                    )
                    item.target = self
                    item.state = profile.isActive ? .on : .off
                    item.representedObject = ["agentId": agent.id, "alias": profile.alias]
                    sub.addItem(item)
                }
                let parent = NSMenuItem(title: agent.name, action: nil, keyEquivalent: "")
                parent.submenu = sub
                menu.addItem(parent)
            }
        }

        menu.addItem(.separator())
        if store.activeSnoozeUntil != nil {
            let unsnooze = NSMenuItem(title: "恢复低额度提醒", action: #selector(menuClearSnooze), keyEquivalent: "")
            unsnooze.target = self
            menu.addItem(unsnooze)
        } else {
            let snooze = NSMenuItem(title: "静音低额度提醒 1 小时", action: #selector(menuSnooze1h), keyEquivalent: "")
            snooze.target = self
            menu.addItem(snooze)
        }

        let settingsItem = NSMenuItem(title: "设置...", action: #selector(menuOpenSettings), keyEquivalent: ",")
        settingsItem.target = self
        menu.addItem(settingsItem)

        menu.addItem(.separator())
        let quitItem = NSMenuItem(title: "退出 Agent Manager", action: #selector(menuQuit), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem.menu = menu
        button.performClick(nil)
        statusItem.menu = nil
    }

    @objc private func menuOpenPanel() { showPanel(forceQuota: false, useMouseLocation: false) }
    @objc private func menuRefresh() { store.refresh(forceQuota: true, manual: true) }
    @objc private func menuSnooze1h() { store.snoozeAlerts(minutes: 60) }
    @objc private func menuClearSnooze() { store.clearAlertSnooze() }
    @objc private func menuQuit() { NSApplication.shared.terminate(nil) }

    @objc private func menuOpenSettings() {
        store.showingSettings = true
        store.loadClaudeHookStatus()
        showPanel(forceQuota: false, useMouseLocation: false)
    }

    @objc private func menuSwitchBest(_ sender: NSMenuItem) {
        if let agentId = sender.representedObject as? String {
            store.switchBest(agentId: agentId)
        }
    }

    @objc private func menuSwitchSpecific(_ sender: NSMenuItem) {
        if let payload = sender.representedObject as? [String: String],
           let agentId = payload["agentId"],
           let alias = payload["alias"] {
            store.switchTo(agentId: agentId, alias: alias)
        }
    }

    private func clampedPanelHeight(_ desired: CGFloat, on screen: NSScreen?) -> CGFloat {
        let visibleFrame = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let screenCap = max(AMTheme.panelMinHeight, visibleFrame.height - 28)
        let maxHeight = min(AMTheme.panelMaxHeight, screenCap)
        return round(min(maxHeight, max(AMTheme.panelMinHeight, desired)))
    }

    private func resizePanel(to desired: CGFloat) {
        guard let panel else { return }
        let screen = panel.screen ?? NSScreen.main ?? NSScreen.screens.first
        let targetHeight = clampedPanelHeight(desired, on: screen)
        guard abs(targetHeight - currentPanelHeight) > 0.5 else { return }
        currentPanelHeight = targetHeight

        let visibleFrame = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        var frame = panel.frame
        let topY = panel.isVisible ? frame.maxY : (visibleFrame.maxY - 6)
        frame.size.width = AMTheme.panelWidth
        frame.size.height = targetHeight
        frame.origin.y = round(topY - targetHeight)

        if panel.isVisible {
            NSAnimationContext.runAnimationGroup { ctx in
                ctx.duration = 0.16
                ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
                panel.animator().setFrame(frame, display: true)
            }
        } else {
            panel.setFrame(frame, display: false)
        }
    }

    private func positionPanelUnderStatusButton(useMouseLocation: Bool) {
        let width = AMTheme.panelWidth
        var anchorX: CGFloat?
        var targetScreen: NSScreen?

        if useMouseLocation {
            let mouseLoc = NSEvent.mouseLocation
            lastClickPoint = mouseLoc
            anchorX = mouseLoc.x
            targetScreen = NSScreen.screens.first(where: { NSMouseInRect(mouseLoc, $0.frame, false) })
        } else if let saved = lastClickPoint {
            anchorX = saved.x
            targetScreen = NSScreen.screens.first(where: { NSMouseInRect(saved, $0.frame, false) })
        }

        if anchorX == nil, let button = statusItem.button, let btnWindow = button.window {
            let btnInWindow = button.convert(button.bounds, to: nil)
            let btnScreenRect = btnWindow.convertToScreen(btnInWindow)
            anchorX = btnScreenRect.midX
            targetScreen = btnWindow.screen
        }

        let screen = targetScreen ?? NSScreen.main ?? NSScreen.screens.first
        let visibleFrame = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let height = clampedPanelHeight(currentPanelHeight, on: screen)
        currentPanelHeight = height
        let resolvedAnchorX = anchorX ?? (visibleFrame.maxX - width / 2.0 - 12)

        var x = resolvedAnchorX - width / 2.0
        x = max(visibleFrame.minX + 8, min(x, visibleFrame.maxX - width - 8))
        let y = visibleFrame.maxY - height - 6

        panel.setFrame(NSRect(x: round(x), y: round(y), width: width, height: height), display: true)
    }

    private func showPanel(forceQuota: Bool = false, useMouseLocation: Bool = false) {
        panelShowGeneration += 1
        store.refresh(forceQuota: forceQuota)
        store.loadConfig()
        store.loadClaudeHookStatus()
        positionPanelUnderStatusButton(useMouseLocation: useMouseLocation)

        panel.alphaValue = 0
        panel.makeKeyAndOrderFront(nil)
        NSApplication.shared.activate(ignoringOtherApps: true)

        NSAnimationContext.runAnimationGroup { ctx in
            ctx.duration = 0.16
            ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            panel.animator().alphaValue = 1
        }
    }

    private func hidePanel() {
        store.recordingHotkeyTarget = nil
        store.cancelDraggingAgent()
        let gen = panelShowGeneration
        NSAnimationContext.runAnimationGroup({ ctx in
            ctx.duration = 0.12
            ctx.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            panel.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
            guard let self, self.panelShowGeneration == gen else { return }
            self.panel.orderOut(nil)
            self.panel.alphaValue = 1
        })
    }

    @objc private func handleExternalOpenRequest() {
        DispatchQueue.main.async { [weak self] in
            self?.showPanel(forceQuota: true, useMouseLocation: false)
        }
    }

    @objc private func togglePanel(_ sender: AnyObject?) {
        if panel.isVisible {
            hidePanel()
        } else {
            showPanel(forceQuota: false, useMouseLocation: sender != nil)
        }
    }
}
