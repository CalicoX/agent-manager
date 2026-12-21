import Carbon.HIToolbox
import Cocoa
import Darwin
import Foundation
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Design Tokens

private enum SagyTheme {
    static let panelWidth: CGFloat = 432
    static let panelMinHeight: CGFloat = 180
    static let panelDefaultHeight: CGFloat = 460
    static let panelMaxHeight: CGFloat = 680
    static let panelRadius: CGFloat = 14
    static let cardRadius: CGFloat = 11
    static let subCardRadius: CGFloat = 8

    static let ok = Color(red: 0.22, green: 0.78, blue: 0.54)
    static let warn = Color(red: 0.96, green: 0.66, blue: 0.18)
    static let danger = Color(red: 0.94, green: 0.36, blue: 0.34)
    static let accentBlue = Color(red: 0.28, green: 0.56, blue: 0.98)

    static let surface = Color.primary.opacity(0.048)
    static let subSurface = Color.primary.opacity(0.038)

    static let spring = Animation.easeInOut(duration: 0.16)
    static let navSpring = Animation.easeInOut(duration: 0.18)
    static let meterSpring = Animation.easeInOut(duration: 0.24)
    static let quickEase = Animation.easeInOut(duration: 0.15)

    static func colorForRemaining(_ rem: Double) -> Color {
        if rem <= 15 { return danger }
        if rem <= 40 { return warn }
        return ok
    }
}

private func friendlyWindowLabel(_ raw: String) -> String {
    let trimmed = raw.trimmingCharacters(in: .whitespaces)
    if trimmed == "168h" { return "7d" }
    if trimmed == "24h" { return "1d" }
    if trimmed.hasSuffix(" 168h") { return trimmed.replacingOccurrences(of: " 168h", with: " 7d") }
    if trimmed.hasSuffix(" 24h") { return trimmed.replacingOccurrences(of: " 24h", with: " 1d") }
    return trimmed
}

// MARK: - Kernel-level Single Instance Guard

private var singleInstanceLockFd: Int32 = -1
private let openPopoverNotification = Notification.Name("com.agentmanager.menubar.openPopover")

private func acquireSingleInstanceLock() -> Bool {
    let lockPath = "/tmp/agent-manager-menubar-\(getuid()).lock"
    let fd = open(lockPath, O_CREAT | O_RDWR, 0o600)
    guard fd >= 0 else { return false }
    if flock(fd, LOCK_EX | LOCK_NB) != 0 {
        close(fd)
        return false
    }
    let pidText = "\(getpid())\n"
    ftruncate(fd, 0)
    _ = pidText.withCString { write(fd, $0, strlen($0)) }
    singleInstanceLockFd = fd
    return true
}

private var appVersionString: String {
    Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String ?? "0.5.2"
}

// MARK: - Global Hotkey Manager (Carbon RegisterEventHotKey - no Accessibility permission required)

private func carbonHotKeyHandler(
    nextHandler: EventHandlerCallRef?,
    event: EventRef?,
    userData: UnsafeMutableRawPointer?
) -> OSStatus {
    guard let userData, let event else { return OSStatus(eventNotHandledErr) }
    let manager = Unmanaged<GlobalHotKeyManager>.fromOpaque(userData).takeUnretainedValue()
    var hotKeyID = EventHotKeyID()
    let status = GetEventParameter(
        event,
        EventParamName(kEventParamDirectObject),
        EventParamType(typeEventHotKeyID),
        nil,
        MemoryLayout<EventHotKeyID>.size,
        nil,
        &hotKeyID
    )
    if status == noErr {
        DispatchQueue.main.async {
            manager.dispatch(id: hotKeyID.id)
        }
    }
    return noErr
}

final class GlobalHotKeyManager {
    static let togglePanelID: UInt32 = 1
    static let switchAgyID: UInt32 = 2
    private static let signature: OSType = 0x53414759 // "SAGY"

    var onTogglePanel: (() -> Void)?
    var onSwitchAntigravity: (() -> Void)?

    private var eventHandlerRef: EventHandlerRef?
    private var hotKeyRefs: [EventHotKeyRef] = []

    init() {
        var eventType = EventTypeSpec(
            eventClass: OSType(kEventClassKeyboard),
            eventKind: UInt32(kEventHotKeyPressed)
        )
        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        InstallEventHandler(
            GetApplicationEventTarget(),
            carbonHotKeyHandler,
            1,
            &eventType,
            selfPtr,
            &eventHandlerRef
        )
    }

    deinit {
        unregisterAll()
        if let handler = eventHandlerRef {
            RemoveEventHandler(handler)
        }
    }

    func unregisterAll() {
        for ref in hotKeyRefs {
            UnregisterEventHotKey(ref)
        }
        hotKeyRefs.removeAll()
    }

    func apply(toggleSpec: String?, switchSpec: String?) {
        unregisterAll()
        if let spec = toggleSpec, !spec.isEmpty {
            register(id: Self.togglePanelID, spec: spec)
        }
        if let spec = switchSpec, !spec.isEmpty {
            register(id: Self.switchAgyID, spec: spec)
        }
    }

    fileprivate func dispatch(id: UInt32) {
        switch id {
        case Self.togglePanelID:
            onTogglePanel?()
        case Self.switchAgyID:
            onSwitchAntigravity?()
        default:
            break
        }
    }

    private func register(id: UInt32, spec: String) {
        guard let parsed = parseHotkeySpec(spec) else { return }
        var ref: EventHotKeyRef?
        let hkID = EventHotKeyID(signature: Self.signature, id: id)
        let status = RegisterEventHotKey(
            parsed.keyCode,
            parsed.modifiers,
            hkID,
            GetApplicationEventTarget(),
            0,
            &ref
        )
        if status == noErr, let ref {
            hotKeyRefs.append(ref)
        }
    }

    private func parseHotkeySpec(_ spec: String) -> (keyCode: UInt32, modifiers: UInt32)? {
        let parts = spec.lowercased().split(separator: "+").map { String($0).trimmingCharacters(in: .whitespaces) }
        guard !parts.isEmpty else { return nil }

        var modifiers: UInt32 = 0
        var keyToken: String?
        for token in parts {
            switch token {
            case "ctrl", "control":
                modifiers |= UInt32(controlKey)
            case "opt", "option", "alt":
                modifiers |= UInt32(optionKey)
            case "shift":
                modifiers |= UInt32(shiftKey)
            case "cmd", "command":
                modifiers |= UInt32(cmdKey)
            default:
                keyToken = token
            }
        }
        guard modifiers != 0, let keyToken, let keyCode = keyCodeMap[keyToken] else { return nil }
        return (keyCode, modifiers)
    }

    private let keyCodeMap: [String: UInt32] = [
        "a": UInt32(kVK_ANSI_A),
        "b": UInt32(kVK_ANSI_B),
        "c": UInt32(kVK_ANSI_C),
        "d": UInt32(kVK_ANSI_D),
        "e": UInt32(kVK_ANSI_E),
        "f": UInt32(kVK_ANSI_F),
        "g": UInt32(kVK_ANSI_G),
        "h": UInt32(kVK_ANSI_H),
        "i": UInt32(kVK_ANSI_I),
        "j": UInt32(kVK_ANSI_J),
        "k": UInt32(kVK_ANSI_K),
        "l": UInt32(kVK_ANSI_L),
        "m": UInt32(kVK_ANSI_M),
        "n": UInt32(kVK_ANSI_N),
        "o": UInt32(kVK_ANSI_O),
        "p": UInt32(kVK_ANSI_P),
        "q": UInt32(kVK_ANSI_Q),
        "r": UInt32(kVK_ANSI_R),
        "s": UInt32(kVK_ANSI_S),
        "t": UInt32(kVK_ANSI_T),
        "u": UInt32(kVK_ANSI_U),
        "v": UInt32(kVK_ANSI_V),
        "w": UInt32(kVK_ANSI_W),
        "x": UInt32(kVK_ANSI_X),
        "y": UInt32(kVK_ANSI_Y),
        "z": UInt32(kVK_ANSI_Z),
        "space": UInt32(kVK_Space),
    ]
}

// MARK: - Data Models (matching `sagy usage --json` & `sagy status --json`)

struct ProfileMeta: Decodable, Identifiable, Equatable {
    let alias: String
    let email: String?
    let note: String?
    var id: String { alias }
}

struct QuotaWindow: Decodable, Identifiable {
    let label: String
    let usedPercent: Double?
    let remainingPercent: Double?
    let resetsAt: String?
    let resetsInSeconds: Int?
    let resetsInText: String?
    let source: String
    let detail: String?

    var id: String { "\(label)-\(source)-\(resetsAt ?? resetsInText ?? "")" }
}

struct TokenUsageStats: Decodable {
    let inputTokens: Int
    let outputTokens: Int
    let cacheReadTokens: Int
    let cacheWriteTokens: Int
    let totalTokens: Int
    let turns: Int
    let sessions: Int
    let estimatedCostUsd: Double?
}

struct DailyUsagePoint: Decodable, Identifiable {
    let date: String
    let totalTokens: Int
    let turns: Int
    let estimatedCostUsd: Double?
    var id: String { date }
}

struct QuotaAlert: Decodable, Identifiable {
    let kind: String
    let agentId: String
    let agentName: String
    let alias: String?
    let label: String
    let remainingPercent: Double?
    let suggestedAlias: String?
    let title: String
    let message: String

    var id: String { "\(kind)-\(agentId)-\(alias ?? "_")-\(label)" }
}

struct UsageBuckets: Decodable {
    let last5h: TokenUsageStats?
    let today: TokenUsageStats?
    let last7d: TokenUsageStats?
}

struct AgentSurfaces: Decodable {
    let cliPath: String?
    let appPath: String?
    let extensionPath: String?
    let configDir: String?
}

struct AgentAccountQuota: Decodable, Identifiable {
    let alias: String
    let email: String?
    let note: String?
    let isActive: Bool
    let updatedAt: String?
    let windows: [QuotaWindow]
    let planNote: String?

    var id: String { alias }
}

struct AgentReport: Decodable, Identifiable {
    let id: String
    let name: String
    let category: String
    let installed: Bool
    let surfaces: AgentSurfaces
    let accountLabel: String?
    let authStatus: String?
    let usage: UsageBuckets
    let dailyTrend: [DailyUsagePoint]?
    let windows: [QuotaWindow]
    let supportsAutoLogin: Bool?
    let loginHint: String?
    let previousAlias: String?
    let profiles: [AgentAccountQuota]?
    let accountQuotas: [AgentAccountQuota]?
    let lastActivityAt: String?
    let notes: [String]
}

struct UsageDashboard: Decodable {
    let generatedAt: String
    let activeAgyAlias: String?
    let agyProfiles: [ProfileMeta]
    let installedCount: Int
    let totalScanned: Int
    let hasLowQuota: Bool?
    let alerts: [QuotaAlert]?
    let agents: [AgentReport]
}

struct StatusPayload: Decodable {
    let activeAlias: String?
    let previousAlias: String?
    let desktopAppName: String
    let desktopRunning: Bool
    let profiles: [ProfileMeta]
}

struct HotkeyConfig: Decodable, Equatable {
    let togglePanel: String?
    let switchAntigravity: String?
}

struct AppConfig: Decodable {
    let notifications: Bool
    let refreshIntervalSeconds: Int
    let hiddenAgentIds: [String]
    let agentOrder: [String]?
    let collapsedAgentIds: [String]?
    let quotaAlertsEnabled: Bool?
    let lowQuotaAlertPercent: Int?
    let hotkeys: HotkeyConfig?
}

struct ConfigPayload: Decodable {
    let config: AppConfig
    let configPath: String
}

struct ClaudeHookStatusPayload: Decodable {
    let enabled: Bool
    let settingsPath: String
    let hookPath: String
    let currentCommand: String?
    let managedBySagy: Bool
}

struct RuntimeHints: Decodable {
    let nodePath: String?
    let repoDir: String?
}

// MARK: - CLI Runner

enum SagyRunner {
    static func resolveCommand() -> (executable: String, baseArgs: [String]) {
        let fm = FileManager.default
        let env = ProcessInfo.processInfo.environment

        if let customBin = env["AGENT_MANAGER_BIN"] ?? env["SAGY_BIN"], fm.isExecutableFile(atPath: customBin) {
            return (customBin, [])
        }

        var hints: RuntimeHints?
        if let resURL = Bundle.main.resourceURL {
            let hintsURL = resURL.appendingPathComponent("runtime.json")
            if let data = try? Data(contentsOf: hintsURL) {
                hints = try? JSONDecoder().decode(RuntimeHints.self, from: data)
            }
        }

        let nodeBin = resolveNodeBinary(preferred: hints?.nodePath)

        if let resURL = Bundle.main.resourceURL {
            let bundled = resURL.appendingPathComponent("agent-manager-core/bin/agent-manager.mjs").path
            if fm.fileExists(atPath: bundled), let node = nodeBin {
                return (node, [bundled])
            }
            let legacyBundled = resURL.appendingPathComponent("sagy-core/bin/sagy.mjs").path
            if fm.fileExists(atPath: legacyBundled), let node = nodeBin {
                return (node, [legacyBundled])
            }
        }

        if let repoDir = hints?.repoDir {
            let repoBin = URL(fileURLWithPath: repoDir).appendingPathComponent("bin/agent-manager.mjs").path
            if fm.fileExists(atPath: repoBin), let node = nodeBin {
                return (node, [repoBin])
            }
        }

        let selfURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
        let siblingBin = selfURL.deletingLastPathComponent().deletingLastPathComponent()
            .appendingPathComponent("bin/agent-manager.mjs").path
        if fm.fileExists(atPath: siblingBin), let node = nodeBin {
            return (node, [siblingBin])
        }

        return ("/usr/bin/env", ["agent-manager"])
    }

    private static func resolveNodeBinary(preferred: String?) -> String? {
        let fm = FileManager.default
        let home = NSHomeDirectory()
        var candidates: [String] = []
        if let preferred, !preferred.isEmpty {
            candidates.append(preferred)
        }
        candidates.append(contentsOf: [
            "/opt/homebrew/bin/node",
            "/usr/local/bin/node",
            "/usr/bin/node",
            "\(home)/.volta/bin/node",
            "\(home)/.asdf/shims/node",
            "\(home)/.local/share/mise/shims/node",
            "\(home)/.bun/bin/bun",
        ])

        for path in candidates where fm.isExecutableFile(atPath: path) {
            return path
        }
        return nil
    }

    @discardableResult
    static func run(_ args: [String], completion: @escaping (Int32, String, String) -> Void) -> Process {
        let cmd = resolveCommand()
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: cmd.executable)
        proc.arguments = cmd.baseArgs + args

        var env = ProcessInfo.processInfo.environment
        let home = NSHomeDirectory()
        let extraPaths = [
            "/opt/homebrew/bin",
            "/usr/local/bin",
            "/usr/bin",
            "/bin",
            "\(home)/.local/bin",
            "\(home)/.bun/bin",
            "\(home)/.volta/bin",
            "\(home)/.npm-global/bin",
        ].joined(separator: ":")
        env["PATH"] = extraPaths + (env["PATH"].map { ":\($0)" } ?? "")
        proc.environment = env

        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        DispatchQueue.global(qos: .userInitiated).async {
            do {
                try proc.run()
                let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
                let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
                proc.waitUntilExit()
                let outStr = String(data: outData, encoding: .utf8) ?? ""
                let errStr = String(data: errData, encoding: .utf8) ?? ""
                DispatchQueue.main.async {
                    completion(proc.terminationStatus, outStr, errStr)
                }
            } catch {
                DispatchQueue.main.async {
                    completion(1, "", error.localizedDescription)
                }
            }
        }
        return proc
    }
}

// MARK: - Observable Store

struct PendingDelete: Equatable {
    let agentId: String
    let alias: String
}

final class SagyStore: ObservableObject {
    @Published var dashboard: UsageDashboard?
    @Published var desktopRunning: Bool = false
    @Published var isLoading: Bool = false
    @Published var isSwitching: Bool = false
    @Published var isAddingAccount: Bool = false
    @Published var switchingTarget: String?
    @Published var errorMessage: String?
    @Published var successToast: String?
    @Published var launchAtLogin: Bool = false
    @Published var showingSettings: Bool = false
    @Published var settingsTab: Int = 0
    @Published var appConfig: AppConfig?
    @Published var claudeHookEnabled: Bool = false
    @Published var claudeHookBusy: Bool = false
    @Published var accountSheetMode: AccountSheetMode = .none
    @Published var accountFormAgentId: String = "antigravity"
    @Published var newAlias: String = ""
    @Published var newEmail: String = ""
    @Published var newNote: String = ""
    @Published var editingAgentId: String?
    @Published var editingAlias: String?
    @Published var editEmail: String = ""
    @Published var editNote: String = ""
    @Published var pendingDelete: PendingDelete?
    @Published var draggingAgentId: String?

    enum AccountSheetMode {
        case none
        case saveCurrent
        case addNew
    }

    var onStatusBarUpdate: ((String, String) -> Void)?
    var onHotkeysChanged: ((HotkeyConfig?) -> Void)?
    var onDesiredHeightChanged: ((CGFloat) -> Void)?

    private var measuredHeaderHeight: CGFloat = 54
    private var measuredBannerHeight: CGFloat = 0
    private var measuredMainBodyHeight: CGFloat = 320
    private var measuredSettingsChromeHeight: CGFloat = 76
    private var measuredSettingsBodyHeight: CGFloat = 460
    private var measuredFooterHeight: CGFloat = 36

    func updateHeightMetric(
        header: CGFloat? = nil,
        banner: CGFloat? = nil,
        mainBody: CGFloat? = nil,
        settingsChrome: CGFloat? = nil,
        settingsBody: CGFloat? = nil,
        footer: CGFloat? = nil
    ) {
        if let header, header > 0 { measuredHeaderHeight = header }
        if let banner { measuredBannerHeight = max(0, banner) }
        if let mainBody, mainBody > 0 { measuredMainBodyHeight = mainBody }
        if let settingsChrome, settingsChrome > 0 { measuredSettingsChromeHeight = settingsChrome }
        if let settingsBody, settingsBody > 0 { measuredSettingsBodyHeight = settingsBody }
        if let footer, footer > 0 { measuredFooterHeight = footer }
        emitDesiredPanelHeight()
    }

    func emitDesiredPanelHeight() {
        let body = showingSettings
            ? (measuredSettingsChromeHeight + measuredSettingsBodyHeight)
            : measuredMainBodyHeight
        let total = measuredHeaderHeight + measuredBannerHeight + body + measuredFooterHeight + 2
        onDesiredHeightChanged?(total)
    }

    private var timer: Timer?
    private var addPollTimer: Timer?
    private let launchAgentURL = URL(fileURLWithPath: "\(NSHomeDirectory())/Library/LaunchAgents/com.agentmanager.menubar.plist")
    private let legacyLaunchAgentURL = URL(fileURLWithPath: "\(NSHomeDirectory())/Library/LaunchAgents/com.sagy.menubar.plist")

    init() {
        let fm = FileManager.default
        if !fm.fileExists(atPath: launchAgentURL.path) && fm.fileExists(atPath: legacyLaunchAgentURL.path) {
            launchAtLogin = true
            setLaunchAtLogin(true)
        } else {
            launchAtLogin = fm.fileExists(atPath: launchAgentURL.path)
        }
    }

    func startAutoRefresh() {
        refresh()
        loadConfig()
        loadClaudeHookStatus()
        configureTimer()
    }

    private func configureTimer() {
        timer?.invalidate()
        let interval = TimeInterval(max(15, appConfig?.refreshIntervalSeconds ?? 60))
        timer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            self?.refresh()
        }
    }

    var activeAlias: String? {
        dashboard?.activeAgyAlias
    }

    var installedAgents: [AgentReport] {
        (dashboard?.agents ?? []).filter { $0.installed }
    }

    var orderedInstalledAgents: [AgentReport] {
        let installed = installedAgents
        let order = appConfig?.agentOrder ?? []
        guard !order.isEmpty else { return installed }
        var rank: [String: Int] = [:]
        for (idx, id) in order.enumerated() {
            rank[id] = idx
        }
        return installed.enumerated().sorted { lhs, rhs in
            let rl = rank[lhs.element.id] ?? (order.count + lhs.offset)
            let rr = rank[rhs.element.id] ?? (order.count + rhs.offset)
            return rl < rr
        }.map { $0.element }
    }

    var visibleAgents: [AgentReport] {
        let hidden = Set(appConfig?.hiddenAgentIds ?? [])
        return orderedInstalledAgents.filter { !hidden.contains($0.id) }
    }

    var lowQuotaAlerts: [QuotaAlert] {
        (dashboard?.alerts ?? []).filter { $0.kind == "low" }
    }

    func isCollapsed(_ agentId: String) -> Bool {
        (appConfig?.collapsedAgentIds ?? []).contains(agentId)
    }

    func agentReport(_ agentId: String) -> AgentReport? {
        dashboard?.agents.first(where: { $0.id == agentId })
    }

    func agentName(_ agentId: String) -> String {
        agentReport(agentId)?.name ?? agentId
    }

    func refresh(forceQuota: Bool = false) {
        isLoading = true
        var args = ["usage", "--json", "--no-auth-check", "--notify-alerts"]
        if forceQuota {
            args.append("--refresh")
        }
        SagyRunner.run(args) { [weak self] code, stdout, stderr in
            guard let self else { return }
            self.isLoading = false
            if code == 0, let data = stdout.data(using: .utf8),
               let parsed = try? JSONDecoder().decode(UsageDashboard.self, from: data) {
                withAnimation(SagyTheme.quickEase) {
                    self.dashboard = parsed
                    self.errorMessage = nil
                }
                self.updateMenuBarTitle()
            } else {
                let err = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                withAnimation(SagyTheme.spring) {
                    self.errorMessage = err.isEmpty ? "无法读取 sagy 数据（exit \(code)）" : err
                }
            }
        }

        SagyRunner.run(["status", "--json"]) { [weak self] code, stdout, _ in
            guard let self else { return }
            if code == 0, let data = stdout.data(using: .utf8),
               let st = try? JSONDecoder().decode(StatusPayload.self, from: data) {
                self.desktopRunning = st.desktopRunning
            }
        }
    }

    func loadConfig() {
        SagyRunner.run(["config", "get", "--json"]) { [weak self] code, stdout, _ in
            guard let self, code == 0, let data = stdout.data(using: .utf8),
                  let payload = try? JSONDecoder().decode(ConfigPayload.self, from: data) else { return }
            self.appConfig = payload.config
            self.configureTimer()
            self.onHotkeysChanged?(payload.config.hotkeys)
        }
    }

    func loadClaudeHookStatus() {
        SagyRunner.run(["hook", "claude", "status", "--json"]) { [weak self] code, stdout, _ in
            guard let self, code == 0, let data = stdout.data(using: .utf8),
                  let status = try? JSONDecoder().decode(ClaudeHookStatusPayload.self, from: data) else { return }
            self.claudeHookEnabled = status.enabled
        }
    }

    func setClaudeHookEnabled(_ enabled: Bool) {
        claudeHookBusy = true
        let action = enabled ? "enable" : "disable"
        SagyRunner.run(["hook", "claude", action, "--json"]) { [weak self] code, stdout, stderr in
            guard let self else { return }
            self.claudeHookBusy = false
            if code == 0, let data = stdout.data(using: .utf8),
               let status = try? JSONDecoder().decode(ClaudeHookStatusPayload.self, from: data) {
                self.claudeHookEnabled = status.enabled
                self.flashToast(enabled ? "已启用 Claude Code statusLine 钩子" : "已关闭 Claude Code 钩子")
                self.refresh()
            } else {
                let err = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                self.errorMessage = err.isEmpty ? "配置 Claude Hook 失败 (exit \(code))" : err
            }
        }
    }

    private func updateConfig(_ key: String, _ value: String) {
        SagyRunner.run(["config", "set", key, value]) { [weak self] code, stdout, stderr in
            guard let self else { return }
            if code == 0, let data = stdout.data(using: .utf8),
               let payload = try? JSONDecoder().decode(ConfigPayload.self, from: data) {
                self.appConfig = payload.config
                self.configureTimer()
                self.onHotkeysChanged?(payload.config.hotkeys)
                self.errorMessage = nil
            } else {
                let err = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                self.errorMessage = err.isEmpty ? "保存配置失败 (exit \(code))" : err
            }
        }
    }

    private func copyConfig(
        notifications: Bool? = nil,
        refreshIntervalSeconds: Int? = nil,
        hiddenAgentIds: [String]? = nil,
        agentOrder: [String]? = nil,
        collapsedAgentIds: [String]? = nil,
        quotaAlertsEnabled: Bool? = nil,
        lowQuotaAlertPercent: Int? = nil,
        hotkeys: HotkeyConfig? = nil
    ) -> AppConfig {
        AppConfig(
            notifications: notifications ?? appConfig?.notifications ?? true,
            refreshIntervalSeconds: refreshIntervalSeconds ?? appConfig?.refreshIntervalSeconds ?? 60,
            hiddenAgentIds: hiddenAgentIds ?? appConfig?.hiddenAgentIds ?? [],
            agentOrder: agentOrder ?? appConfig?.agentOrder ?? [],
            collapsedAgentIds: collapsedAgentIds ?? appConfig?.collapsedAgentIds ?? [],
            quotaAlertsEnabled: quotaAlertsEnabled ?? appConfig?.quotaAlertsEnabled ?? true,
            lowQuotaAlertPercent: lowQuotaAlertPercent ?? appConfig?.lowQuotaAlertPercent ?? 15,
            hotkeys: hotkeys ?? appConfig?.hotkeys
        )
    }

    func setNotifications(_ enabled: Bool) {
        appConfig = copyConfig(notifications: enabled)
        updateConfig("notifications", enabled ? "true" : "false")
    }

    func setQuotaAlertsEnabled(_ enabled: Bool) {
        appConfig = copyConfig(quotaAlertsEnabled: enabled)
        updateConfig("quota-alerts", enabled ? "true" : "false")
    }

    func setLowQuotaAlertPercent(_ percent: Int) {
        appConfig = copyConfig(lowQuotaAlertPercent: percent)
        updateConfig("low-quota-alert", String(percent))
    }

    func setRefreshInterval(_ seconds: Int) {
        appConfig = copyConfig(refreshIntervalSeconds: seconds)
        updateConfig("refresh-interval", String(seconds))
    }

    func setHotkeyToggle(_ spec: String) {
        let next = HotkeyConfig(togglePanel: spec, switchAntigravity: appConfig?.hotkeys?.switchAntigravity)
        appConfig = copyConfig(hotkeys: next)
        onHotkeysChanged?(next)
        updateConfig("hotkey-toggle", spec.isEmpty ? "none" : spec)
    }

    func setHotkeySwitch(_ spec: String) {
        let next = HotkeyConfig(togglePanel: appConfig?.hotkeys?.togglePanel, switchAntigravity: spec)
        appConfig = copyConfig(hotkeys: next)
        onHotkeysChanged?(next)
        updateConfig("hotkey-switch", spec.isEmpty ? "none" : spec)
    }

    func setAgentHidden(_ agentId: String, hidden: Bool) {
        var ids = Set(appConfig?.hiddenAgentIds ?? [])
        if hidden { ids.insert(agentId) } else { ids.remove(agentId) }
        let list = Array(ids)
        withAnimation(SagyTheme.spring) {
            appConfig = copyConfig(hiddenAgentIds: list)
        }
        updateConfig("hidden-agents", list.isEmpty ? "none" : list.joined(separator: ","))
    }

    func toggleAgentCollapsed(_ agentId: String) {
        var ids = Set(appConfig?.collapsedAgentIds ?? [])
        if ids.contains(agentId) { ids.remove(agentId) } else { ids.insert(agentId) }
        let list = Array(ids)
        withAnimation(SagyTheme.spring) {
            appConfig = copyConfig(collapsedAgentIds: list)
        }
        updateConfig("collapsed-agents", list.isEmpty ? "none" : list.joined(separator: ","))
    }

    func moveAgent(_ agentId: String, direction: Int) {
        var order = orderedInstalledAgents.map { $0.id }
        guard let idx = order.firstIndex(of: agentId) else { return }
        let target = direction == Int.min ? 0 : idx + direction
        guard target >= 0, target < order.count, target != idx else { return }
        let item = order.remove(at: idx)
        order.insert(item, at: target)
        withAnimation(SagyTheme.spring) {
            appConfig = copyConfig(agentOrder: order)
        }
        updateConfig("agent-order", order.joined(separator: ","))
    }

    func reorderAgent(from sourceId: String, to targetId: String) {
        guard sourceId != targetId else { return }
        var order = orderedInstalledAgents.map { $0.id }
        guard let fromIdx = order.firstIndex(of: sourceId),
              let toIdx = order.firstIndex(of: targetId) else { return }
        let item = order.remove(at: fromIdx)
        order.insert(item, at: toIdx)
        withAnimation(SagyTheme.spring) {
            appConfig = copyConfig(agentOrder: order)
        }
    }

    func persistAgentOrder() {
        let order = orderedInstalledAgents.map { $0.id }
        guard !order.isEmpty else { return }
        updateConfig("agent-order", order.joined(separator: ","))
    }

    func toggleNext(agentId: String) {
        guard !isSwitching else { return }
        isSwitching = true
        switchingTarget = agentId
        errorMessage = nil
        onStatusBarUpdate?("arrow.triangle.2.circlepath", "Agent Manager · 正在切换 \(agentName(agentId)) 账号...")

        SagyRunner.run(["toggle", "--agent", agentId, "--json"]) { [weak self] code, _, stderr in
            guard let self else { return }
            self.isSwitching = false
            self.switchingTarget = nil
            if code == 0 {
                self.flashToast("已切换 \(self.agentName(agentId)) 下一个账号")
                self.refresh(forceQuota: true)
            } else {
                let err = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                self.errorMessage = err.isEmpty ? "切换失败 (exit \(code))" : err
                self.updateMenuBarTitle()
            }
        }
    }

    func switchTo(agentId: String, alias: String) {
        guard !isSwitching else { return }
        isSwitching = true
        switchingTarget = "\(agentId)/\(alias)"
        errorMessage = nil
        onStatusBarUpdate?("arrow.triangle.2.circlepath", "Agent Manager · 正在切换至 \(alias)...")

        SagyRunner.run(["switch", alias, "--agent", agentId, "--json"]) { [weak self] code, _, stderr in
            guard let self else { return }
            self.isSwitching = false
            self.switchingTarget = nil
            if code == 0 {
                self.flashToast("已切换 \(self.agentName(agentId)) 至 \(alias)")
                self.refresh(forceQuota: true)
            } else {
                let err = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                self.errorMessage = err.isEmpty ? "切换失败 (exit \(code))" : err
                self.updateMenuBarTitle()
            }
        }
    }

    func rollback(agentId: String) {
        guard !isSwitching else { return }
        isSwitching = true
        errorMessage = nil
        onStatusBarUpdate?("arrow.uturn.backward.circle", "Agent Manager · 正在回滚 \(agentName(agentId))...")

        SagyRunner.run(["rollback", "--agent", agentId]) { [weak self] code, _, stderr in
            guard let self else { return }
            self.isSwitching = false
            if code == 0 {
                self.flashToast("已回滚 \(self.agentName(agentId)) 到上一凭证")
                self.refresh(forceQuota: true)
            } else {
                let err = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                self.errorMessage = err.isEmpty ? "回滚失败 (exit \(code))" : err
                self.updateMenuBarTitle()
            }
        }
    }

    func openSaveCurrentSheet(agentId: String) {
        let profiles = agentReport(agentId)?.profiles ?? []
        withAnimation(SagyTheme.spring) {
            accountFormAgentId = agentId
            newAlias = profiles.isEmpty ? "personal" : ""
            newEmail = ""
            newNote = ""
            errorMessage = nil
            editingAlias = nil
            pendingDelete = nil
            accountSheetMode = .saveCurrent
        }
    }

    func openAddNewSheet(agentId: String) {
        let profiles = agentReport(agentId)?.profiles ?? []
        let existing = Set(profiles.map { $0.alias })
        withAnimation(SagyTheme.spring) {
            if !existing.contains("work") {
                newAlias = "work"
            } else if !existing.contains("personal") {
                newAlias = "personal"
            } else {
                newAlias = "account\(profiles.count + 1)"
            }
            accountFormAgentId = agentId
            newEmail = ""
            newNote = ""
            errorMessage = nil
            editingAlias = nil
            pendingDelete = nil
            accountSheetMode = .addNew
        }
    }

    func closeAccountForm() {
        if isAddingAccount {
            cancelAddAccount()
        }
        withAnimation(SagyTheme.spring) {
            accountSheetMode = .none
        }
    }

    func saveCurrentAccount(agentId: String, alias: String, email: String, note: String) {
        let trimmedAlias = alias.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedAlias.isEmpty else { return }
        var args = ["save", trimmedAlias, "--agent", agentId, "--json"]
        if !email.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            args.append(contentsOf: ["--email", email.trimmingCharacters(in: .whitespacesAndNewlines)])
        }
        if !note.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            args.append(contentsOf: ["--note", note.trimmingCharacters(in: .whitespacesAndNewlines)])
        }

        isSwitching = true
        errorMessage = nil
        SagyRunner.run(args) { [weak self] code, _, stderr in
            guard let self else { return }
            self.isSwitching = false
            if code == 0 {
                self.accountSheetMode = .none
                self.newAlias = ""
                self.newEmail = ""
                self.newNote = ""
                self.flashToast("已保存账号 \(trimmedAlias)")
                self.refresh(forceQuota: true)
            } else {
                let err = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                self.errorMessage = err.isEmpty ? "保存失败 (exit \(code))" : err
            }
        }
    }

    private func shellQuote(_ value: String) -> String {
        "'\(value.replacingOccurrences(of: "'", with: "'\\''"))'"
    }

    func addAccountViaLogin(agentId: String, alias: String, email: String, note: String) {
        let trimmedAlias = alias.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedAlias.isEmpty, !isAddingAccount else { return }

        let cmd = SagyRunner.resolveCommand()
        var parts: [String] = [shellQuote(cmd.executable)]
        parts.append(contentsOf: cmd.baseArgs.map { shellQuote($0) })
        parts.append("add")
        parts.append(shellQuote(trimmedAlias))
        parts.append("--agent")
        parts.append(shellQuote(agentId))
        let trimmedEmail = email.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedEmail.isEmpty {
            parts.append("--email")
            parts.append(shellQuote(trimmedEmail))
        }
        let trimmedNote = note.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmedNote.isEmpty {
            parts.append("--note")
            parts.append(shellQuote(trimmedNote))
        }

        let appBundlePath = Bundle.main.bundlePath
        let fullShellCmd = "\(parts.joined(separator: " ")) && open \(shellQuote(appBundlePath))"

        let appleScriptSource = """
        on run argv
            set cmdText to item 1 of argv
            tell application "Terminal"
                activate
                do script cmdText
            end tell
        end run
        """

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/usr/bin/osascript")
        proc.arguments = ["-e", appleScriptSource, fullShellCmd]
        do {
            try proc.run()
        } catch {
            errorMessage = "无法打开终端执行登录: \(error.localizedDescription)"
            return
        }

        isAddingAccount = true
        errorMessage = nil
        onStatusBarUpdate?("arrow.triangle.2.circlepath", "Agent Manager · 等待 \(agentName(agentId)) 新账号登录完成...")

        addPollTimer?.invalidate()
        let deadline = Date().addingTimeInterval(300)
        addPollTimer = Timer.scheduledTimer(withTimeInterval: 2.0, repeats: true) { [weak self] t in
            guard let self else {
                t.invalidate()
                return
            }
            if Date() > deadline {
                self.cancelAddAccount()
                return
            }
            SagyRunner.run(["list", "--agent", agentId, "--json"]) { [weak self] code, stdout, _ in
                guard let self, code == 0, let data = stdout.data(using: .utf8),
                      let st = try? JSONDecoder().decode(StatusPayload.self, from: data) else { return }
                if st.profiles.contains(where: { $0.alias == trimmedAlias }) {
                    self.addPollTimer?.invalidate()
                    self.addPollTimer = nil
                    self.isAddingAccount = false
                    self.accountSheetMode = .none
                    self.newAlias = ""
                    self.newEmail = ""
                    self.newNote = ""
                    self.flashToast("新账号 \(trimmedAlias) 添加成功！")
                    self.refresh(forceQuota: true)
                }
            }
        }
    }

    func cancelAddAccount() {
        addPollTimer?.invalidate()
        addPollTimer = nil
        isAddingAccount = false
        updateMenuBarTitle()
    }

    func requestDeleteAccount(agentId: String, alias: String) {
        withAnimation(SagyTheme.spring) {
            accountSheetMode = .none
            editingAlias = nil
            pendingDelete = PendingDelete(agentId: agentId, alias: alias)
        }
    }

    func cancelDeleteAccount() {
        withAnimation(SagyTheme.spring) {
            pendingDelete = nil
        }
    }

    func confirmDeleteAccount() {
        guard let target = pendingDelete else { return }
        withAnimation(SagyTheme.spring) {
            pendingDelete = nil
        }
        removeAccount(agentId: target.agentId, alias: target.alias)
    }

    private func removeAccount(agentId: String, alias: String) {
        guard !isSwitching, !isAddingAccount else { return }
        isSwitching = true
        SagyRunner.run(["remove", alias, "--agent", agentId]) { [weak self] code, _, stderr in
            guard let self else { return }
            self.isSwitching = false
            if code == 0 {
                self.flashToast("已移除账号 \(alias)")
                self.refresh()
            } else {
                let err = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                self.errorMessage = err.isEmpty ? "移除失败 (exit \(code))" : err
            }
        }
    }

    func beginEdit(agentId: String, profile: AgentAccountQuota) {
        withAnimation(SagyTheme.spring) {
            editingAgentId = agentId
            editingAlias = profile.alias
            editEmail = profile.email ?? ""
            editNote = profile.note ?? ""
            accountSheetMode = .none
            pendingDelete = nil
        }
    }

    func cancelEdit() {
        withAnimation(SagyTheme.spring) {
            editingAgentId = nil
            editingAlias = nil
            editEmail = ""
            editNote = ""
        }
    }

    func saveEdit() {
        guard let agentId = editingAgentId, let alias = editingAlias else { return }
        var args = ["edit", alias, "--agent", agentId, "--json"]
        args.append(contentsOf: ["--email", editEmail.trimmingCharacters(in: .whitespacesAndNewlines)])
        args.append(contentsOf: ["--note", editNote.trimmingCharacters(in: .whitespacesAndNewlines)])
        isSwitching = true
        SagyRunner.run(args) { [weak self] code, _, stderr in
            guard let self else { return }
            self.isSwitching = false
            if code == 0 {
                self.cancelEdit()
                self.flashToast("已更新账号 \(alias)")
                self.refresh()
            } else {
                let err = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                self.errorMessage = err.isEmpty ? "更新失败 (exit \(code))" : err
            }
        }
    }

    func setLaunchAtLogin(_ enabled: Bool) {
        let fm = FileManager.default
        if enabled {
            let execPath = Bundle.main.executablePath ?? CommandLine.arguments[0]
            let plist: [String: Any] = [
                "Label": "com.agentmanager.menubar",
                "ProgramArguments": [execPath],
                "RunAtLoad": true,
                "KeepAlive": false,
            ]
            do {
                try fm.createDirectory(at: launchAgentURL.deletingLastPathComponent(), withIntermediateDirectories: true)
                let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
                try data.write(to: launchAgentURL)
                try? fm.removeItem(at: legacyLaunchAgentURL)
                launchAtLogin = true
                flashToast("已开启开机自启")
            } catch {
                errorMessage = "设置开机自启失败: \(error.localizedDescription)"
                launchAtLogin = false
            }
        } else {
            try? fm.removeItem(at: launchAgentURL)
            try? fm.removeItem(at: legacyLaunchAgentURL)
            launchAtLogin = false
            flashToast("已关闭开机自启")
        }
    }

    func openConfigFolder() {
        let dir = "\(NSHomeDirectory())/.config/agent-manager"
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        NSWorkspace.shared.open(URL(fileURLWithPath: dir))
    }

    private func updateMenuBarTitle() {
        let hasLow = dashboard?.hasLowQuota == true
        let symbol = hasLow ? "bolt.badge.exclamationmark" : "bolt.fill"
        var tip = activeAlias.map { "Agent Manager · 当前账号: \($0)" } ?? "Agent Manager"
        if let firstAlert = lowQuotaAlerts.first {
            tip = "Agent Manager · 低额度预警: \(firstAlert.message)"
        }
        onStatusBarUpdate?(symbol, tip)
    }

    private func flashToast(_ msg: String) {
        withAnimation(SagyTheme.spring) {
            successToast = msg
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
            if self?.successToast == msg {
                withAnimation(SagyTheme.spring) {
                    self?.successToast = nil
                }
            }
        }
    }
}

// MARK: - Small Shared Controls

struct IconActionButton: View {
    let systemName: String
    let helpText: String
    var isActive: Bool = false
    var isDisabled: Bool = false
    let action: () -> Void

    var body: some View {
        Button(action: action) {
            Image(systemName: systemName)
                .font(.system(size: 13, weight: .medium))
                .foregroundColor(isActive ? SagyTheme.accentBlue : .secondary)
                .frame(width: 28, height: 28)
                .background(isActive ? SagyTheme.accentBlue.opacity(0.14) : Color.primary.opacity(0.045))
                .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                .animation(SagyTheme.quickEase, value: isActive)
        }
        .buttonStyle(.plain)
        .disabled(isDisabled)
        .help(helpText)
    }
}

struct HotkeyPill: View {
    let spec: String

    var body: some View {
        HStack(spacing: 3) {
            ForEach(Array(formatHotkeyTokens(spec).enumerated()), id: \.offset) { _, token in
                Text(token)
                    .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                    .foregroundColor(.secondary)
            }
        }
        .padding(.horizontal, 7)
        .padding(.vertical, 2.5)
        .background(Color.primary.opacity(0.07))
        .clipShape(RoundedRectangle(cornerRadius: 5, style: .continuous))
    }
}

private func formatHotkeyTokens(_ spec: String) -> [String] {
    let parts = spec.lowercased().split(separator: "+").map { String($0) }
    var out: [String] = []
    for p in parts {
        switch p {
        case "ctrl", "control": out.append("⌃")
        case "opt", "option", "alt": out.append("⌥")
        case "shift": out.append("⇧")
        case "cmd", "command": out.append("⌘")
        case "space": out.append("Space")
        default: out.append(p.uppercased())
        }
    }
    return out
}

private func formatHotkeyBadge(_ spec: String) -> String {
    formatHotkeyTokens(spec).joined(separator: " ")
}

// MARK: - Reusable Form & Confirmation Cards

struct AccountFormCard: View {
    @ObservedObject var store: SagyStore

    var body: some View {
        let agentId = store.accountFormAgentId
        let report = store.agentReport(agentId)
        let agentName = report?.name ?? agentId
        let isAddMode = store.accountSheetMode == .addNew
        let supportsAutoLogin = report?.supportsAutoLogin ?? false
        let loginHint = report?.loginHint

        return VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("\(agentName) · \(isAddMode ? "登录新账号" : "保存当前登录")")
                    .font(.system(size: 11.5, weight: .semibold))
                Spacer()
                Button {
                    store.closeAccountForm()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundColor(.secondary)
                        .frame(width: 20, height: 20)
                        .background(Color.primary.opacity(0.06))
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
            }

            if isAddMode {
                if supportsAutoLogin {
                    Text("自动注销并打开终端登录，完成后自动捕获快照。")
                        .font(.system(size: 10))
                        .foregroundColor(.secondary)
                } else {
                    let hintSuffix = loginHint.map { "（\($0)）" } ?? ""
                    Text("暂不支持自动登录\(hintSuffix)，请先在客户端登录新账号后保存当前。")
                        .font(.system(size: 10))
                        .foregroundColor(.secondary)
                        .fixedSize(horizontal: false, vertical: true)
                }
            }

            TextField("别名（如 personal / work）", text: $store.newAlias)
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
                .disabled(store.isAddingAccount)
            TextField("邮箱备注（可选）", text: $store.newEmail)
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
                .disabled(store.isAddingAccount)
            TextField("计划备注（如 Pro / Team，可选）", text: $store.newNote)
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
                .disabled(store.isAddingAccount)

            if store.isAddingAccount {
                HStack(spacing: 6) {
                    ProgressView().controlSize(.small)
                    Text("等待终端登录完成...")
                        .font(.system(size: 10.5))
                        .foregroundColor(SagyTheme.accentBlue)
                    Spacer()
                    Button("取消") { store.cancelAddAccount() }
                        .controlSize(.mini)
                }
            } else if isAddMode && supportsAutoLogin {
                HStack(spacing: 8) {
                    Button {
                        store.saveCurrentAccount(
                            agentId: agentId,
                            alias: store.newAlias,
                            email: store.newEmail,
                            note: store.newNote
                        )
                    } label: {
                        Text("保存当前")
                            .font(.system(size: 11))
                    }
                    .controlSize(.small)
                    .buttonStyle(.bordered)
                    .disabled(store.newAlias.trimmingCharacters(in: .whitespaces).isEmpty || store.isSwitching)

                    Spacer()

                    Button {
                        store.addAccountViaLogin(
                            agentId: agentId,
                            alias: store.newAlias,
                            email: store.newEmail,
                            note: store.newNote
                        )
                    } label: {
                        HStack(spacing: 4) {
                            Image(systemName: "terminal")
                                .font(.system(size: 10))
                            Text("打开终端登录")
                                .font(.system(size: 11, weight: .semibold))
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .controlSize(.small)
                    .disabled(store.newAlias.trimmingCharacters(in: .whitespaces).isEmpty)
                }
            } else {
                HStack {
                    Spacer()
                    Button("取消") { store.closeAccountForm() }
                        .controlSize(.small)
                    Button("保存当前账号") {
                        store.saveCurrentAccount(
                            agentId: agentId,
                            alias: store.newAlias,
                            email: store.newEmail,
                            note: store.newNote
                        )
                    }
                    .controlSize(.small)
                    .buttonStyle(.borderedProminent)
                    .disabled(store.newAlias.trimmingCharacters(in: .whitespaces).isEmpty || store.isSwitching)
                }
            }
        }
        .padding(11)
        .background(SagyTheme.accentBlue.opacity(0.10))
        .clipShape(RoundedRectangle(cornerRadius: SagyTheme.cardRadius, style: .continuous))
    }
}

struct ProfileEditCard: View {
    @ObservedObject var store: SagyStore

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack {
                Text("编辑账号 · \(store.editingAlias ?? "")")
                    .font(.system(size: 11.5, weight: .semibold))
                Text(store.agentName(store.editingAgentId ?? ""))
                    .font(.system(size: 10))
                    .foregroundColor(.secondary)
                Spacer()
                Button {
                    store.cancelEdit()
                } label: {
                    Image(systemName: "xmark")
                        .font(.system(size: 10, weight: .semibold))
                        .foregroundColor(.secondary)
                        .frame(width: 20, height: 20)
                        .background(Color.primary.opacity(0.06))
                        .clipShape(Circle())
                }
                .buttonStyle(.plain)
            }
            TextField("邮箱备注", text: $store.editEmail)
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
            TextField("计划 / 备注", text: $store.editNote)
                .textFieldStyle(.roundedBorder)
                .controlSize(.small)
            HStack {
                Spacer()
                Button("取消") { store.cancelEdit() }
                    .controlSize(.small)
                Button("保存修改") { store.saveEdit() }
                    .controlSize(.small)
                    .buttonStyle(.borderedProminent)
                    .disabled(store.isSwitching)
            }
        }
        .padding(11)
        .background(SagyTheme.accentBlue.opacity(0.10))
        .clipShape(RoundedRectangle(cornerRadius: SagyTheme.cardRadius, style: .continuous))
    }
}

struct DeleteConfirmCard: View {
    @ObservedObject var store: SagyStore
    let target: PendingDelete

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(spacing: 6) {
                Image(systemName: "trash.fill")
                    .font(.system(size: 11))
                    .foregroundColor(SagyTheme.danger)
                Text("确认移除账号 \(target.alias)？")
                    .font(.system(size: 11.5, weight: .semibold))
                Spacer()
            }
            Text("将移除 \(store.agentName(target.agentId)) 中该账号的 Keychain 快照，无法撤销。")
                .font(.system(size: 10))
                .foregroundColor(.secondary)
                .fixedSize(horizontal: false, vertical: true)
            HStack {
                Spacer()
                Button("取消") { store.cancelDeleteAccount() }
                    .controlSize(.small)
                Button("确认删除") { store.confirmDeleteAccount() }
                    .controlSize(.small)
                    .buttonStyle(.borderedProminent)
                    .tint(SagyTheme.danger)
            }
        }
        .padding(11)
        .background(SagyTheme.danger.opacity(0.11))
        .clipShape(RoundedRectangle(cornerRadius: SagyTheme.cardRadius, style: .continuous))
    }
}

private struct HeightMeasureKey: PreferenceKey {
    static var defaultValue: CGFloat = 0
    static func reduce(value: inout CGFloat, nextValue: () -> CGFloat) {
        value = max(value, nextValue())
    }
}

private struct HeightReader: View {
    let onChange: (CGFloat) -> Void

    var body: some View {
        GeometryReader { geo in
            Color.clear
                .preference(key: HeightMeasureKey.self, value: geo.size.height)
        }
        .onPreferenceChange(HeightMeasureKey.self) { height in
            onChange(height)
        }
    }
}

// MARK: - SwiftUI Popover View

struct PopoverRootView: View {
    @ObservedObject var store: SagyStore

    var body: some View {
        VStack(spacing: 0) {
            headerBar
                .background(HeightReader { store.updateHeightMetric(header: $0) })
            Divider().opacity(0.6)

            Group {
                if let err = store.errorMessage {
                    bannerView(text: err, color: SagyTheme.danger, icon: "exclamationmark.triangle.fill") {
                        withAnimation(SagyTheme.spring) {
                            store.errorMessage = nil
                        }
                    }
                    .transition(.opacity)
                } else if let toast = store.successToast {
                    bannerView(text: toast, color: SagyTheme.ok, icon: "checkmark.circle.fill") {
                        withAnimation(SagyTheme.spring) {
                            store.successToast = nil
                        }
                    }
                    .transition(.opacity)
                } else if !store.showingSettings, let alert = store.lowQuotaAlerts.first {
                    lowQuotaBanner(alert)
                        .transition(.opacity)
                }
            }
            .background(HeightReader { store.updateHeightMetric(banner: $0) })
            .animation(SagyTheme.spring, value: store.errorMessage)
            .animation(SagyTheme.spring, value: store.successToast)
            .animation(SagyTheme.spring, value: store.showingSettings)

            ZStack(alignment: .top) {
                if store.showingSettings {
                    SettingsView(store: store)
                        .transition(.opacity)
                } else {
                    ScrollView(showsIndicators: false) {
                        VStack(alignment: .leading, spacing: 10) {
                            if let pending = store.pendingDelete {
                                DeleteConfirmCard(store: store, target: pending)
                                    .transition(.opacity)
                            }
                            if store.editingAlias != nil {
                                ProfileEditCard(store: store)
                                    .transition(.opacity)
                            }
                            if store.accountSheetMode != .none {
                                AccountFormCard(store: store)
                                    .transition(.opacity)
                            }
                            agentsSection
                        }
                        .padding(.horizontal, 12)
                        .padding(.vertical, 10)
                        .background(HeightReader { store.updateHeightMetric(mainBody: $0) })
                        .animation(SagyTheme.spring, value: store.pendingDelete)
                        .animation(SagyTheme.spring, value: store.editingAlias)
                        .animation(SagyTheme.spring, value: store.accountSheetMode)
                    }
                    .frame(maxHeight: .infinity)
                    .transition(.opacity)
                }
            }
            .frame(maxHeight: .infinity)
            .clipped()
            .animation(SagyTheme.navSpring, value: store.showingSettings)
            .onChange(of: store.showingSettings) { _ in
                store.emitDesiredPanelHeight()
            }

            Divider().opacity(0.6)
            footerBar
                .background(HeightReader { store.updateHeightMetric(footer: $0) })
        }
        .frame(width: SagyTheme.panelWidth)
        .frame(maxHeight: .infinity)
    }

    private var headerIcon: some View {
        Group {
            if store.dashboard?.hasLowQuota == true {
                ZStack {
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(
                            LinearGradient(
                                colors: [SagyTheme.warn, SagyTheme.danger],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                        )
                    Image(systemName: "exclamationmark")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundColor(.white)
                }
            } else if let iconURL = Bundle.main.resourceURL?.appendingPathComponent("app-icon-128.png"),
                      let nsImg = NSImage(contentsOf: iconURL) {
                Image(nsImage: nsImg)
                    .resizable()
                    .interpolation(.high)
                    .clipShape(RoundedRectangle(cornerRadius: 8.5, style: .continuous))
            } else {
                ZStack {
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(
                            LinearGradient(
                                colors: [Color(red: 0.25, green: 0.56, blue: 0.99), Color(red: 0.36, green: 0.42, blue: 0.96)],
                                startPoint: .topLeading,
                                endPoint: .bottomTrailing
                            )
                        )
                    Image(systemName: "bolt.fill")
                        .font(.system(size: 14, weight: .bold))
                        .foregroundColor(.white)
                }
            }
        }
        .frame(width: 32, height: 32)
    }

    private var headerBar: some View {
        HStack(spacing: 10) {
            headerIcon

            VStack(alignment: .leading, spacing: 1.5) {
                HStack(spacing: 6) {
                    Text("Agent Manager")
                        .font(.system(size: 15, weight: .semibold))
                    Text("v\(appVersionString)")
                        .font(.system(size: 10.5, weight: .medium, design: .monospaced))
                        .foregroundColor(.secondary)
                        .padding(.horizontal, 5)
                        .padding(.vertical, 1.5)
                        .background(Color.primary.opacity(0.06))
                        .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                }
                Text("多账号切换 & 额度监控")
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)
            }

            Spacer()

            HStack(spacing: 5) {
                IconActionButton(
                    systemName: store.isLoading ? "arrow.triangle.2.circlepath" : "arrow.clockwise",
                    helpText: "刷新状态与用量",
                    isDisabled: store.isLoading
                ) {
                    store.refresh(forceQuota: true)
                }

                IconActionButton(
                    systemName: store.showingSettings ? "gearshape.fill" : "gearshape",
                    helpText: "设置",
                    isActive: store.showingSettings
                ) {
                    withAnimation(SagyTheme.navSpring) {
                        store.showingSettings.toggle()
                    }
                    if store.showingSettings {
                        store.loadClaudeHookStatus()
                    }
                }

                IconActionButton(
                    systemName: "power",
                    helpText: "退出 Agent Manager"
                ) {
                    NSApplication.shared.terminate(nil)
                }
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 10)
    }

    private func lowQuotaBanner(_ alert: QuotaAlert) -> some View {
        HStack(spacing: 7) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 10.5))
                .foregroundColor(SagyTheme.warn)
            Text(alert.message)
                .font(.system(size: 10.5))
                .lineLimit(1)
            Spacer()
            if let suggested = alert.suggestedAlias {
                Button("切到 \(suggested)") {
                    store.switchTo(agentId: alert.agentId, alias: suggested)
                }
                .controlSize(.mini)
                .buttonStyle(.borderedProminent)
                .tint(SagyTheme.warn)
                .disabled(store.isSwitching)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6.5)
        .background(SagyTheme.warn.opacity(0.11))
    }

    private func bannerView(text: String, color: Color, icon: String, onDismiss: @escaping () -> Void) -> some View {
        HStack(spacing: 6) {
            Image(systemName: icon)
                .font(.system(size: 10.5))
                .foregroundColor(color)
            Text(text)
                .font(.system(size: 10.5))
                .lineLimit(2)
            Spacer()
            Button(action: onDismiss) {
                Image(systemName: "xmark")
                    .font(.system(size: 9, weight: .semibold))
                    .foregroundColor(.secondary)
            }
            .buttonStyle(.plain)
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6.5)
        .background(color.opacity(0.11))
    }

    private var agentsSection: some View {
        VStack(alignment: .leading, spacing: 9) {
            HStack(spacing: 6) {
                Text("已安装 \(store.visibleAgents.count)")
                    .font(.system(size: 11.5, weight: .semibold))
                    .foregroundColor(.secondary)
                Spacer()
                if let toggleHK = store.appConfig?.hotkeys?.togglePanel, !toggleHK.isEmpty {
                    HotkeyPill(spec: toggleHK)
                }
            }
            .padding(.horizontal, 2)

            if store.visibleAgents.isEmpty {
                VStack(spacing: 6) {
                    Image(systemName: store.isLoading ? "sparkle.magnifyingglass" : "tray")
                        .font(.system(size: 18))
                        .foregroundColor(.secondary)
                    Text(store.isLoading ? "正在扫描本机 AI Agent..." : "主面板暂无显示的 Agent")
                        .font(.system(size: 11))
                        .foregroundColor(.secondary)
                }
                .frame(maxWidth: .infinity)
                .padding(.vertical, 28)
                .background(SagyTheme.surface)
                .clipShape(RoundedRectangle(cornerRadius: SagyTheme.cardRadius, style: .continuous))
            } else {
                ForEach(store.visibleAgents) { agent in
                    AgentRowCard(store: store, agent: agent)
                }
            }
        }
    }

    private var footerBar: some View {
        HStack(spacing: 8) {
            Circle()
                .fill(store.dashboard?.hasLowQuota == true ? SagyTheme.warn : SagyTheme.ok)
                .frame(width: 7, height: 7)
            Text(
                store.isSwitching
                    ? "正在切换..."
                    : store.dashboard?.hasLowQuota == true
                        ? "额度预警"
                        : "运行正常"
            )
            .font(.system(size: 11.5))
            .foregroundColor(.secondary)

            Spacer()

            if let gen = store.dashboard?.generatedAt {
                Text(shortTime(gen))
                    .font(.system(size: 11, design: .monospaced))
                    .foregroundColor(.secondary.opacity(0.85))
            }

            Button {
                store.openConfigFolder()
            } label: {
                HStack(spacing: 3.5) {
                    Image(systemName: "folder")
                        .font(.system(size: 10.5))
                    Text("配置")
                        .font(.system(size: 11.5))
                }
                .foregroundColor(.secondary)
            }
            .buttonStyle(.plain)
            .help("打开 ~/.config/agent-manager")
        }
        .padding(.horizontal, 13)
        .padding(.vertical, 8.5)
    }

    private func shortTime(_ iso: String) -> String {
        let parser = ISO8601DateFormatter()
        parser.formatOptions = [.withInternetDateTime, .withFractionalSeconds]
        let date = parser.date(from: iso) ?? ISO8601DateFormatter().date(from: iso)
        guard let date else { return "" }
        let df = DateFormatter()
        df.dateFormat = "HH:mm"
        return "更新 \(df.string(from: date))"
    }
}

// MARK: - Compact 2-Column Quota Cell

struct QuotaCellView: View {
    let win: QuotaWindow
    var dimmed: Bool = false

    private var remaining: Double? {
        if let rem = win.remainingPercent { return min(100, max(0, rem)) }
        if let used = win.usedPercent { return min(100, max(0, 100 - used)) }
        return nil
    }

    var body: some View {
        let tint = remaining.map { SagyTheme.colorForRemaining($0) } ?? .secondary
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(friendlyWindowLabel(win.label))
                    .font(.system(size: 11, weight: .medium))
                    .foregroundColor(dimmed ? .secondary : .primary.opacity(0.88))
                    .lineLimit(1)
                Spacer(minLength: 2)
                if let rem = remaining {
                    Text("剩余 \(String(format: "%.0f%%", rem))")
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundColor(dimmed ? tint.opacity(0.75) : tint)
                        .lineLimit(1)
                }
            }

            if let rem = remaining {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(Color.primary.opacity(0.09))
                        Capsule()
                            .fill(dimmed ? tint.opacity(0.55) : tint)
                            .frame(width: rem <= 0 ? 0 : max(4, geo.size.width * CGFloat(rem / 100.0)))
                            .animation(SagyTheme.meterSpring, value: rem)
                            .animation(SagyTheme.quickEase, value: dimmed)
                    }
                }
                .frame(height: 4.5)
            }

            HStack(spacing: 4) {
                if let resetText = win.resetsInText, !resetText.isEmpty {
                    Text("↻ \(resetText)")
                        .font(.system(size: 10, design: .monospaced))
                        .foregroundColor(.secondary.opacity(0.82))
                        .lineLimit(1)
                } else {
                    Text(" ")
                        .font(.system(size: 10))
                }
                Spacer(minLength: 0)
                if win.source != "exact" {
                    Text(win.source == "estimated" ? "推算" : win.source == "configured" ? "周期" : "未知")
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundColor(win.source == "estimated" ? SagyTheme.warn : SagyTheme.accentBlue)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 0.5)
                        .background(
                            (win.source == "estimated" ? SagyTheme.warn : SagyTheme.accentBlue).opacity(0.14)
                        )
                        .clipShape(RoundedRectangle(cornerRadius: 3.5, style: .continuous))
                }
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6.5)
        .background(Color.primary.opacity(dimmed ? 0.02 : 0.036))
        .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
    }
}

// MARK: - KPI Usage Strip & Refined Sparkline

struct UsageKpiStrip: View {
    let usage: UsageBuckets

    private var items: [(label: String, value: String, sub: String)] {
        var list: [(String, String, String)] = []
        if let u = usage.last5h {
            list.append(("5h", u.totalTokens > 0 ? fmtTokens(u.totalTokens) : "\(u.turns) 轮", fmtCost(u.estimatedCostUsd)))
        }
        if let u = usage.today {
            list.append(("今日", u.totalTokens > 0 ? fmtTokens(u.totalTokens) : "\(u.turns) 轮", fmtCost(u.estimatedCostUsd)))
        }
        if let u = usage.last7d {
            list.append(("7d", u.totalTokens > 0 ? fmtTokens(u.totalTokens) : "\(u.turns) 轮", fmtCost(u.estimatedCostUsd)))
        }
        return list
    }

    var body: some View {
        let cols = items
        if !cols.isEmpty {
            HStack(spacing: 0) {
                ForEach(Array(cols.enumerated()), id: \.offset) { idx, item in
                    if idx > 0 {
                        Rectangle()
                            .fill(Color.primary.opacity(0.08))
                            .frame(width: 0.75, height: 28)
                    }
                    VStack(alignment: .leading, spacing: 2) {
                        HStack(spacing: 4) {
                            Text(item.label)
                                .font(.system(size: 10, weight: .medium))
                                .foregroundColor(.secondary)
                            if !item.sub.isEmpty {
                                Text(item.sub)
                                    .font(.system(size: 10, design: .monospaced))
                                    .foregroundColor(.secondary.opacity(0.75))
                            }
                        }
                        Text(item.value)
                            .font(.system(size: 13.5, weight: .semibold, design: .monospaced))
                            .foregroundColor(.primary.opacity(0.94))
                    }
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .padding(.horizontal, idx == 0 ? 3 : 9)
                }
            }
            .padding(.horizontal, 8)
            .padding(.vertical, 7)
            .background(Color.primary.opacity(0.028))
            .clipShape(RoundedRectangle(cornerRadius: 7.5, style: .continuous))
        }
    }

    private func fmtTokens(_ n: Int) -> String {
        if n >= 1_000_000 { return String(format: "%.1fM", Double(n) / 1_000_000.0) }
        if n >= 1_000 { return String(format: "%.1fK", Double(n) / 1_000.0) }
        return "\(n)"
    }

    private func fmtCost(_ usd: Double?) -> String {
        guard let usd, usd > 0 else { return "" }
        if usd < 0.01 { return "<$0.01" }
        if usd >= 10 { return String(format: "≈$%.0f", usd) }
        return String(format: "≈$%.2f", usd)
    }
}

struct MiniTrendChart: View {
    let points: [DailyUsagePoint]

    var body: some View {
        let maxVal = max(1.0, points.map { Double($0.totalTokens > 0 ? $0.totalTokens : $0.turns) }.max() ?? 1.0)
        HStack(alignment: .center, spacing: 8) {
            Text("7d 趋势")
                .font(.system(size: 10, weight: .medium))
                .foregroundColor(.secondary.opacity(0.78))
                .frame(width: 42, alignment: .leading)

            HStack(alignment: .bottom, spacing: 6) {
                ForEach(Array(points.enumerated()), id: \.element.id) { idx, pt in
                    let isToday = idx == points.count - 1
                    let rawVal = Double(pt.totalTokens > 0 ? pt.totalTokens : pt.turns)
                    let height: CGFloat = rawVal <= 0 ? 3.5 : max(5.5, CGFloat(rawVal / maxVal) * 22.0)
                    VStack(spacing: 2.5) {
                        ZStack(alignment: .bottom) {
                            Capsule()
                                .fill(Color.primary.opacity(0.05))
                                .frame(width: 9, height: 22)
                            Capsule()
                                .fill(
                                    rawVal <= 0
                                        ? Color.primary.opacity(0.11)
                                        : isToday
                                            ? SagyTheme.accentBlue
                                            : SagyTheme.accentBlue.opacity(0.45)
                                )
                                .frame(width: 9, height: height)
                                .animation(SagyTheme.meterSpring, value: height)
                        }
                        Text(String(pt.date.suffix(2)))
                            .font(.system(size: 9.5, design: .monospaced))
                            .foregroundColor(isToday ? .primary.opacity(0.85) : .secondary.opacity(0.7))
                    }
                    .frame(maxWidth: .infinity)
                    .help("\(pt.date): \(pt.totalTokens > 0 ? "\(pt.totalTokens) tok" : "\(pt.turns) 轮")")
                }
            }
        }
        .padding(.horizontal, 6)
        .padding(.top, 2)
    }
}

// MARK: - Agent Card

struct AgentRowCard: View {
    @ObservedObject var store: SagyStore
    let agent: AgentReport

    private var profileList: [AgentAccountQuota] {
        agent.profiles ?? agent.accountQuotas ?? []
    }

    private var isCollapsed: Bool {
        store.isCollapsed(agent.id)
    }

    private var surfaceSummary: String {
        var tags: [String] = []
        if agent.surfaces.cliPath != nil { tags.append("CLI") }
        if agent.surfaces.appPath != nil { tags.append("App") }
        if agent.surfaces.extensionPath != nil { tags.append("插件") }
        return tags.joined(separator: " · ")
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            cardHeader

            if agent.installed && !isCollapsed {
                VStack(alignment: .leading, spacing: 8) {
                    if !profileList.isEmpty {
                        VStack(spacing: 6) {
                            ForEach(profileList) { profile in
                                accountBlock(profile)
                            }
                        }
                    } else {
                        if !agent.windows.isEmpty {
                            windowsGrid(agent.windows, dimmed: false)
                        }
                    }

                    UsageKpiStrip(usage: agent.usage)

                    if let trend = agent.dailyTrend, !trend.isEmpty {
                        MiniTrendChart(points: trend)
                    }

                    if profileList.isEmpty {
                        unconfiguredBar
                    }

                    if !agent.notes.isEmpty {
                        ForEach(agent.notes, id: \.self) { note in
                            Text(note)
                                .font(.system(size: 9))
                                .foregroundColor(.secondary.opacity(0.8))
                                .lineLimit(2)
                        }
                    }
                }
                .transition(.opacity)
            }
        }
        .padding(10)
        .background(SagyTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: SagyTheme.cardRadius, style: .continuous))
        .animation(SagyTheme.spring, value: isCollapsed)
    }

    private var cardHeader: some View {
        HStack(spacing: 10) {
            Button {
                store.toggleAgentCollapsed(agent.id)
            } label: {
                HStack(spacing: 7) {
                    Image(systemName: "chevron.right")
                        .font(.system(size: 10, weight: .bold))
                        .foregroundColor(.secondary)
                        .frame(width: 14, height: 16)
                        .rotationEffect(.degrees(isCollapsed ? 0 : 90))
                        .animation(SagyTheme.spring, value: isCollapsed)

                    Circle()
                        .fill(agent.installed ? SagyTheme.ok : Color.gray.opacity(0.35))
                        .frame(width: 7.5, height: 7.5)

                    Text(agent.name)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundColor(.primary)
                        .lineLimit(1)

                    if isCollapsed, let active = profileList.first(where: { $0.isActive }) {
                        Text(active.alias)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundColor(SagyTheme.accentBlue)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(SagyTheme.accentBlue.opacity(0.13))
                            .clipShape(RoundedRectangle(cornerRadius: 4.5, style: .continuous))
                            .transition(.opacity)
                    }

                    Spacer(minLength: 4)

                    if !surfaceSummary.isEmpty {
                        Text(surfaceSummary)
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundColor(.secondary.opacity(0.78))
                    }
                }
                .contentShape(Rectangle())
            }
            .buttonStyle(.plain)

            HStack(spacing: 6) {
                if profileList.count >= 2 {
                    Button {
                        store.toggleNext(agentId: agent.id)
                    } label: {
                        Image(systemName: "arrow.left.arrow.right")
                            .font(.system(size: 11, weight: .semibold))
                            .foregroundColor(SagyTheme.accentBlue)
                            .frame(width: 24, height: 24)
                            .background(SagyTheme.accentBlue.opacity(0.12))
                            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help("切换到下一个账号")
                    .disabled(store.isSwitching)
                }

                Menu {
                    if profileList.count >= 2 {
                        Button("切换下一号") {
                            store.toggleNext(agentId: agent.id)
                        }
                    }
                    Button("保存当前登录快照") {
                        store.openSaveCurrentSheet(agentId: agent.id)
                    }
                    Button("添加 / 登录新账号...") {
                        store.openAddNewSheet(agentId: agent.id)
                    }
                    if let prev = agent.previousAlias, !prev.isEmpty {
                        Divider()
                        Button("回滚到上一个凭证（\(prev)）") {
                            store.rollback(agentId: agent.id)
                        }
                    }
                    Divider()
                    Button(isCollapsed ? "展开卡片" : "折叠卡片") {
                        store.toggleAgentCollapsed(agent.id)
                    }
                } label: {
                    Image(systemName: "ellipsis")
                        .font(.system(size: 12.5, weight: .semibold))
                        .foregroundColor(.secondary)
                        .frame(width: 24, height: 24)
                        .background(Color.primary.opacity(0.045))
                        .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
            }
        }
    }

    private func accountBlock(_ profile: AgentAccountQuota) -> some View {
        Button {
            if !profile.isActive {
                store.switchTo(agentId: agent.id, alias: profile.alias)
            }
        } label: {
            VStack(alignment: .leading, spacing: 6.5) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(profile.isActive ? SagyTheme.ok : Color.secondary.opacity(0.3))
                        .frame(width: 7, height: 7)
                    Text(profile.alias)
                        .font(.system(size: 12.5, weight: profile.isActive ? .semibold : .medium))
                        .foregroundColor(profile.isActive ? .primary : .secondary)
                        .lineLimit(1)
                    if profile.isActive {
                        Text("当前")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundColor(SagyTheme.ok)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(SagyTheme.ok.opacity(0.14))
                            .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                    }
                    if let note = profile.note, !note.isEmpty {
                        Text(note)
                            .font(.system(size: 10, weight: .medium))
                            .foregroundColor(.secondary)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(Color.primary.opacity(0.06))
                            .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                    }
                    Spacer(minLength: 4)
                    if let email = profile.email, !email.isEmpty {
                        Text(email)
                            .font(.system(size: 10.5))
                            .foregroundColor(.secondary.opacity(0.82))
                            .lineLimit(1)
                            .truncationMode(.middle)
                    } else if !profile.isActive {
                        Text("点击切换")
                            .font(.system(size: 10))
                            .foregroundColor(.secondary.opacity(0.68))
                    }
                }

                if !profile.windows.isEmpty {
                    windowsGrid(profile.windows, dimmed: !profile.isActive)
                }
            }
            .padding(8.5)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(
                profile.isActive
                    ? SagyTheme.accentBlue.opacity(0.12)
                    : SagyTheme.subSurface
            )
            .clipShape(RoundedRectangle(cornerRadius: SagyTheme.subCardRadius, style: .continuous))
            .animation(SagyTheme.quickEase, value: profile.isActive)
        }
        .buttonStyle(.plain)
        .disabled(store.isSwitching || store.isAddingAccount)
        .contextMenu {
            if !profile.isActive {
                Button("切换到 \(profile.alias)") {
                    store.switchTo(agentId: agent.id, alias: profile.alias)
                }
            }
            Button("编辑备注 \(profile.alias)") {
                store.beginEdit(agentId: agent.id, profile: profile)
            }
            Divider()
            Button("移除账号 \(profile.alias)") {
                store.requestDeleteAccount(agentId: agent.id, alias: profile.alias)
            }
        }
    }

    @ViewBuilder
    private func windowsGrid(_ windows: [QuotaWindow], dimmed: Bool) -> some View {
        if windows.count == 1 {
            QuotaCellView(win: windows[0], dimmed: dimmed)
        } else {
            LazyVGrid(
                columns: [
                    GridItem(.flexible(minimum: 110), spacing: 6),
                    GridItem(.flexible(minimum: 110), spacing: 6),
                ],
                spacing: 6
            ) {
                ForEach(windows) { win in
                    QuotaCellView(win: win, dimmed: dimmed)
                }
            }
        }
    }

    private var unconfiguredBar: some View {
        HStack(spacing: 7) {
            Text("尚未保存账号快照")
                .font(.system(size: 11))
                .foregroundColor(.secondary.opacity(0.85))
            Spacer()
            Button("保存当前") {
                store.openSaveCurrentSheet(agentId: agent.id)
            }
            .font(.system(size: 11, weight: .medium))
            .foregroundColor(.primary.opacity(0.9))
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(Color.primary.opacity(0.065))
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .buttonStyle(.plain)

            Button("+ 添加") {
                store.openAddNewSheet(agentId: agent.id)
            }
            .font(.system(size: 11, weight: .medium))
            .foregroundColor(SagyTheme.accentBlue)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(SagyTheme.accentBlue.opacity(0.13))
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .buttonStyle(.plain)
            .disabled(store.isSwitching || store.isAddingAccount)
        }
        .padding(.top, 2)
    }
}

// MARK: - Settings View

struct SettingsView: View {
    @ObservedObject var store: SagyStore

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Button {
                        withAnimation(SagyTheme.navSpring) {
                            store.showingSettings = false
                        }
                    } label: {
                        HStack(spacing: 3.5) {
                            Image(systemName: "chevron.left")
                                .font(.system(size: 11, weight: .semibold))
                            Text("返回")
                                .font(.system(size: 12.5))
                        }
                        .foregroundColor(.secondary)
                    }
                    .buttonStyle(.plain)
                    Spacer()
                    Text("设置")
                        .font(.system(size: 13.5, weight: .semibold))
                    Spacer()
                    Text("v\(appVersionString)")
                        .font(.system(size: 10.5, design: .monospaced))
                        .foregroundColor(.secondary)
                }
                .padding(.horizontal, 12)
                .padding(.vertical, 8)

                Picker("", selection: Binding(
                    get: { store.settingsTab },
                    set: { next in
                        withAnimation(SagyTheme.quickEase) {
                            store.settingsTab = next
                        }
                    }
                )) {
                    Text("通用偏好").tag(0)
                    Text("账号管理").tag(1)
                }
                .pickerStyle(.segmented)
                .padding(.horizontal, 12)
                .padding(.bottom, 8)

                Divider().opacity(0.6)
            }
            .background(HeightReader { store.updateHeightMetric(settingsChrome: $0) })

            ScrollView(showsIndicators: false) {
                VStack(alignment: .leading, spacing: 10) {
                    if let pending = store.pendingDelete {
                        DeleteConfirmCard(store: store, target: pending)
                            .transition(.opacity)
                    }
                    if store.editingAlias != nil {
                        ProfileEditCard(store: store)
                            .transition(.opacity)
                    }
                    if store.accountSheetMode != .none {
                        AccountFormCard(store: store)
                            .transition(.opacity)
                    }
                    if store.settingsTab == 0 {
                        generalTab
                            .transition(.opacity)
                    } else {
                        accountsTab
                            .transition(.opacity)
                    }
                }
                .padding(12)
                .background(HeightReader { store.updateHeightMetric(settingsBody: $0) })
                .animation(SagyTheme.spring, value: store.pendingDelete)
                .animation(SagyTheme.spring, value: store.editingAlias)
                .animation(SagyTheme.spring, value: store.accountSheetMode)
                .animation(SagyTheme.quickEase, value: store.settingsTab)
            }
            .frame(maxHeight: .infinity)
            .clipped()
        }
    }

    private var generalTab: some View {
        VStack(alignment: .leading, spacing: 10) {
            settingsGroup("通用偏好") {
                Toggle(isOn: Binding(
                    get: { store.launchAtLogin },
                    set: { store.setLaunchAtLogin($0) }
                )) {
                    Text("开机自启").font(.system(size: 12.5))
                }
                .toggleStyle(.checkbox)
                .controlSize(.small)

                Toggle(isOn: Binding(
                    get: { store.appConfig?.notifications ?? true },
                    set: { store.setNotifications($0) }
                )) {
                    Text("切换与预警时发送系统通知").font(.system(size: 12.5))
                }
                .toggleStyle(.checkbox)
                .controlSize(.small)

                Toggle(isOn: Binding(
                    get: { store.appConfig?.quotaAlertsEnabled ?? true },
                    set: { store.setQuotaAlertsEnabled($0) }
                )) {
                    Text("低额度预警 & 恢复提醒").font(.system(size: 12.5))
                }
                .toggleStyle(.checkbox)
                .controlSize(.small)

                HStack {
                    Text("预警阈值").font(.system(size: 12.5))
                    Spacer(minLength: 8)
                    Picker("", selection: Binding(
                        get: { store.appConfig?.lowQuotaAlertPercent ?? 15 },
                        set: { store.setLowQuotaAlertPercent($0) }
                    )) {
                        Text("剩余 ≤10%").tag(10)
                        Text("剩余 ≤15%").tag(15)
                        Text("剩余 ≤20%").tag(20)
                        Text("剩余 ≤30%").tag(30)
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .fixedSize()
                    .controlSize(.small)
                }

                HStack {
                    Text("自动刷新间隔").font(.system(size: 12.5))
                    Spacer(minLength: 8)
                    Picker("", selection: Binding(
                        get: { store.appConfig?.refreshIntervalSeconds ?? 60 },
                        set: { store.setRefreshInterval($0) }
                    )) {
                        Text("30 秒").tag(30)
                        Text("60 秒").tag(60)
                        Text("2 分钟").tag(120)
                        Text("5 分钟").tag(300)
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .fixedSize()
                    .controlSize(.small)
                }

                HStack {
                    Text("配置文件目录").font(.system(size: 12.5))
                    Spacer(minLength: 8)
                    Button("打开") { store.openConfigFolder() }
                        .controlSize(.small)
                }
            }

            settingsGroup("全局快捷键") {
                HStack {
                    Text("唤起/隐藏面板").font(.system(size: 12.5))
                    Spacer(minLength: 8)
                    Picker("", selection: Binding(
                        get: { store.appConfig?.hotkeys?.togglePanel ?? "ctrl+opt+s" },
                        set: { store.setHotkeyToggle($0) }
                    )) {
                        Text("⌃ ⌥ S").tag("ctrl+opt+s")
                        Text("⌘ ⇧ S").tag("cmd+shift+s")
                        Text("⌃ ⌥ Space").tag("ctrl+opt+space")
                        Text("关闭").tag("")
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .fixedSize()
                    .controlSize(.small)
                }

                HStack {
                    Text("切 AGY 下一号").font(.system(size: 12.5))
                    Spacer(minLength: 8)
                    Picker("", selection: Binding(
                        get: { store.appConfig?.hotkeys?.switchAntigravity ?? "ctrl+opt+a" },
                        set: { store.setHotkeySwitch($0) }
                    )) {
                        Text("⌃ ⌥ A").tag("ctrl+opt+a")
                        Text("⌘ ⇧ A").tag("cmd+shift+a")
                        Text("关闭").tag("")
                    }
                    .labelsHidden()
                    .pickerStyle(.menu)
                    .fixedSize()
                    .controlSize(.small)
                }
            }

            settingsGroup("集成扩展") {
                HStack {
                    VStack(alignment: .leading, spacing: 1) {
                        Text("Claude Code 官方配额 Hook")
                            .font(.system(size: 12.5))
                        Text("自动合并 ~/.claude/settings.json")
                            .font(.system(size: 10.5))
                            .foregroundColor(.secondary)
                    }
                    Spacer()
                    Toggle("", isOn: Binding(
                        get: { store.claudeHookEnabled },
                        set: { store.setClaudeHookEnabled($0) }
                    ))
                    .labelsHidden()
                    .toggleStyle(.switch)
                    .controlSize(.small)
                    .disabled(store.claudeHookBusy)
                }
            }

            settingsGroup("面板显示与排序") {
                let ordered = store.orderedInstalledAgents
                if ordered.isEmpty {
                    Text("未检测到已安装的 Agent")
                        .font(.system(size: 10.5))
                        .foregroundColor(.secondary)
                } else {
                    VStack(spacing: 4) {
                        ForEach(ordered) { agent in
                            HStack(spacing: 8) {
                                Toggle(isOn: Binding(
                                    get: { !(store.appConfig?.hiddenAgentIds ?? []).contains(agent.id) },
                                    set: { store.setAgentHidden(agent.id, hidden: !$0) }
                                )) {
                                    Text(agent.name).font(.system(size: 12.5))
                                }
                                .toggleStyle(.checkbox)
                                .controlSize(.small)
                                Spacer()
                                Image(systemName: "line.3.horizontal")
                                    .font(.system(size: 12, weight: .medium))
                                    .foregroundColor(.secondary.opacity(0.65))
                                    .frame(width: 22, height: 22)
                                    .help("拖动排序")
                            }
                            .padding(.horizontal, 6)
                            .padding(.vertical, 3)
                            .background(
                                store.draggingAgentId == agent.id
                                    ? SagyTheme.accentBlue.opacity(0.12)
                                    : Color.clear
                            )
                            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                            .opacity(store.draggingAgentId == agent.id ? 0.65 : 1.0)
                            .contentShape(Rectangle())
                            .onDrag {
                                store.draggingAgentId = agent.id
                                return NSItemProvider(object: agent.id as NSString)
                            }
                            .onDrop(
                                of: [UTType.text],
                                delegate: AgentDropDelegate(targetId: agent.id, store: store)
                            )
                            .animation(SagyTheme.quickEase, value: store.draggingAgentId)
                        }
                    }
                    .animation(SagyTheme.spring, value: store.appConfig?.agentOrder)
                    .onDrop(of: [UTType.text], delegate: AgentContainerDropDelegate(store: store))
                }
            }

            Text("凭证快照保存于 macOS Keychain；全局快捷键通过 Carbon 注册，无需辅助功能权限。")
                .font(.system(size: 10.5))
                .foregroundColor(.secondary.opacity(0.8))
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 2)
        }
    }

    private func settingsGroup<Content: View>(_ title: String, @ViewBuilder content: () -> Content) -> some View {
        VStack(alignment: .leading, spacing: 9) {
            Text(title)
                .font(.system(size: 11, weight: .semibold))
                .foregroundColor(.secondary)
            content()
        }
        .padding(11)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(SagyTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: SagyTheme.cardRadius, style: .continuous))
    }

    private var accountsTab: some View {
        VStack(alignment: .leading, spacing: 10) {
            if store.orderedInstalledAgents.isEmpty {
                Text("未检测到已安装的 Agent")
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(SagyTheme.surface)
                    .clipShape(RoundedRectangle(cornerRadius: SagyTheme.cardRadius, style: .continuous))
            } else {
                ForEach(store.orderedInstalledAgents) { agent in
                    accountManagementCard(agent)
                }
            }
        }
    }

    private func accountManagementCard(_ agent: AgentReport) -> some View {
        let profiles = agent.profiles ?? agent.accountQuotas ?? []
        return VStack(alignment: .leading, spacing: 7) {
            HStack(spacing: 6) {
                Text(agent.name)
                    .font(.system(size: 13, weight: .semibold))
                Text(agent.id)
                    .font(.system(size: 10.5, design: .monospaced))
                    .foregroundColor(.secondary.opacity(0.75))
                Spacer()
                if let prev = agent.previousAlias, !prev.isEmpty {
                    Button("回滚") { store.rollback(agentId: agent.id) }
                        .buttonStyle(.plain)
                        .font(.system(size: 9.5))
                        .foregroundColor(.secondary)
                        .disabled(store.isSwitching)
                }
                if profiles.count >= 2 {
                    Button("切换下一号") { store.toggleNext(agentId: agent.id) }
                        .buttonStyle(.plain)
                        .font(.system(size: 9.5, weight: .medium))
                        .foregroundColor(SagyTheme.accentBlue)
                        .disabled(store.isSwitching)
                }
            }

            if profiles.isEmpty {
                Text("暂无已保存账号")
                    .font(.system(size: 10))
                    .foregroundColor(.secondary)
            } else {
                ForEach(profiles) { profile in
                    HStack(spacing: 6) {
                        Circle()
                            .fill(profile.isActive ? SagyTheme.ok : Color.secondary.opacity(0.3))
                            .frame(width: 6, height: 6)
                        VStack(alignment: .leading, spacing: 1) {
                            HStack(spacing: 4) {
                                Text(profile.alias)
                                    .font(.system(size: 12.5, weight: profile.isActive ? .semibold : .regular))
                                if profile.isActive {
                                    Text("当前")
                                        .font(.system(size: 10, weight: .medium))
                                        .foregroundColor(SagyTheme.ok)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 0.5)
                                        .background(SagyTheme.ok.opacity(0.14))
                                        .clipShape(RoundedRectangle(cornerRadius: 3.5, style: .continuous))
                                }
                                if let note = profile.note, !note.isEmpty {
                                    Text(note)
                                        .font(.system(size: 10))
                                        .foregroundColor(.secondary)
                                }
                            }
                            if let email = profile.email, !email.isEmpty {
                                Text(email)
                                    .font(.system(size: 10.5))
                                    .foregroundColor(.secondary)
                                    .lineLimit(1)
                            }
                        }
                        Spacer()
                        if !profile.isActive {
                            Button("切换") { store.switchTo(agentId: agent.id, alias: profile.alias) }
                                .controlSize(.mini)
                                .disabled(store.isSwitching)
                        }
                        Button("编辑") { store.beginEdit(agentId: agent.id, profile: profile) }
                            .controlSize(.mini)
                        Button("删除") { store.requestDeleteAccount(agentId: agent.id, alias: profile.alias) }
                            .controlSize(.mini)
                    }
                    .padding(.vertical, 2.5)
                }
            }

            HStack(spacing: 8) {
                Button("保存当前") { store.openSaveCurrentSheet(agentId: agent.id) }
                    .controlSize(.small)
                    .buttonStyle(.bordered)
                Button("+ 添加账号") { store.openAddNewSheet(agentId: agent.id) }
                    .controlSize(.small)
                    .buttonStyle(.bordered)
                    .disabled(store.isSwitching || store.isAddingAccount)
                Spacer()
            }
        }
        .padding(10)
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(SagyTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: SagyTheme.cardRadius, style: .continuous))
    }
}

// MARK: - Drag & Drop Reorder Delegates

struct AgentDropDelegate: DropDelegate {
    let targetId: String
    let store: SagyStore

    func dropEntered(info: DropInfo) {
        guard let draggingId = store.draggingAgentId, draggingId != targetId else { return }
        store.reorderAgent(from: draggingId, to: targetId)
    }

    func dropUpdated(info: DropInfo) -> DropProposal? {
        DropProposal(operation: .move)
    }

    func performDrop(info: DropInfo) -> Bool {
        store.draggingAgentId = nil
        store.persistAgentOrder()
        return true
    }
}

struct AgentContainerDropDelegate: DropDelegate {
    let store: SagyStore

    func dropUpdated(info: DropInfo) -> DropProposal? {
        DropProposal(operation: .move)
    }

    func performDrop(info: DropInfo) -> Bool {
        store.draggingAgentId = nil
        store.persistAgentOrder()
        return true
    }
}

// MARK: - Floating Status Bar Panel

final class FloatingMenuPanel: NSPanel {
    override var canBecomeKey: Bool { true }
    override var canBecomeMain: Bool { false }
}

// MARK: - AppDelegate

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var panel: FloatingMenuPanel!
    private let store = SagyStore()
    private let hotKeyManager = GlobalHotKeyManager()
    private var outsideClickMonitor: Any?
    private var escKeyMonitor: Any?

    func applicationDidFinishLaunching(_ notification: Notification) {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        if let button = statusItem.button {
            button.title = ""
            applyStatusIcon(symbolName: "bolt.fill", tooltip: "Agent Manager")
            button.action = #selector(togglePanel(_:))
            button.target = self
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

        escKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            if event.keyCode == 53, let p = self?.panel, p.isVisible {
                self?.hidePanel()
                return nil
            }
            return event
        }

        DistributedNotificationCenter.default().addObserver(
            self,
            selector: #selector(handleExternalOpenRequest),
            name: openPopoverNotification,
            object: nil
        )
    }

    private var currentPanelHeight: CGFloat = SagyTheme.panelDefaultHeight

    private func setupFloatingPanel() {
        let rect = NSRect(x: 0, y: 0, width: SagyTheme.panelWidth, height: currentPanelHeight)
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
        vibrancy.layer?.cornerRadius = SagyTheme.panelRadius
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
        if let monitor = outsideClickMonitor {
            NSEvent.removeMonitor(monitor)
        }
        if let monitor = escKeyMonitor {
            NSEvent.removeMonitor(monitor)
        }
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

    private var lastClickPoint: NSPoint?

    private func clampedPanelHeight(_ desired: CGFloat, on screen: NSScreen?) -> CGFloat {
        let visibleFrame = screen?.visibleFrame ?? NSRect(x: 0, y: 0, width: 1440, height: 900)
        let screenCap = max(SagyTheme.panelMinHeight, visibleFrame.height - 28)
        let maxHeight = min(SagyTheme.panelMaxHeight, screenCap)
        return round(min(maxHeight, max(SagyTheme.panelMinHeight, desired)))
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
        frame.size.width = SagyTheme.panelWidth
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
        let width = SagyTheme.panelWidth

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

    private var panelShowGeneration: Int = 0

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

// Enforce strictly single instance before launching NSApplication.
if !acquireSingleInstanceLock() {
    DistributedNotificationCenter.default().postNotificationName(
        openPopoverNotification,
        object: nil,
        userInfo: nil,
        deliverImmediately: true
    )
    RunLoop.current.run(until: Date(timeIntervalSinceNow: 0.15))
    exit(0)
}

let app = NSApplication.shared
app.setActivationPolicy(.accessory)
let delegate = AppDelegate()
app.delegate = delegate
app.run()
