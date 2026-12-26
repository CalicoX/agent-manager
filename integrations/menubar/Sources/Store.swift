import AppKit
import Combine
import Foundation
import SwiftUI

// MARK: - Observable Store

struct PendingDelete: Equatable {
    let agentId: String
    let alias: String
}

final class AgentManagerStore: ObservableObject {
    @Published var dashboard: UsageDashboard?
    @Published var desktopRunning: Bool = false
    @Published var isLoading: Bool = false
    @Published var isManualRefreshing: Bool = false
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
    @Published var expanded30dAgents: Set<String> = []
    @Published var recordingHotkeyTarget: String?
    @Published var updateState: UpdateCheckState = .idle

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
    private var activeRefreshProcess: Process?
    private var activeRefreshIsForced: Bool = false
    private var refreshGeneration: Int = 0
    private var manualRefreshStartedAt: Date?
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

    func refresh(forceQuota: Bool = false, manual: Bool = false) {
        if manual {
            if isManualRefreshing,
               let started = manualRefreshStartedAt,
               Date().timeIntervalSince(started) < 12.0 {
                return
            }
            if let existing = activeRefreshProcess, existing.isRunning, activeRefreshIsForced, !isManualRefreshing {
                isManualRefreshing = true
                manualRefreshStartedAt = Date()
                return
            }
            if let existing = activeRefreshProcess, existing.isRunning {
                existing.terminate()
            }
            activeRefreshProcess = nil
            isManualRefreshing = true
            manualRefreshStartedAt = Date()
        } else {
            // Avoid piling up overlapping background refresh processes.
            if let existing = activeRefreshProcess, existing.isRunning {
                return
            }
        }

        refreshGeneration += 1
        let gen = refreshGeneration
        activeRefreshIsForced = forceQuota
        isLoading = true

        var args = ["usage", "--json", "--no-auth-check", "--notify-alerts"]
        if forceQuota {
            args.append("--refresh")
        }
        let proc = AgentManagerRunner.run(args, timeout: 30.0) { [weak self] code, stdout, stderr in
            guard let self, self.refreshGeneration == gen else { return }
            let wasManual = self.isManualRefreshing
            self.activeRefreshProcess = nil
            self.activeRefreshIsForced = false
            self.isLoading = false
            self.isManualRefreshing = false
            self.manualRefreshStartedAt = nil

            if code == 0, let data = stdout.data(using: .utf8),
               let parsed = try? JSONDecoder().decode(UsageDashboard.self, from: data) {
                withAnimation(AMTheme.quickEase) {
                    self.dashboard = parsed
                    self.errorMessage = nil
                }
                self.updateMenuBarTitle()
                if wasManual {
                    self.flashToast("已刷新最新额度")
                }
            } else {
                let err = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                withAnimation(AMTheme.quickFade) {
                    self.errorMessage = err.isEmpty ? "无法读取数据（exit \(code)）" : err
                }
            }
        }
        activeRefreshProcess = proc

        AgentManagerRunner.run(["status", "--json"], timeout: 10.0) { [weak self] code, stdout, _ in
            guard let self else { return }
            if code == 0, let data = stdout.data(using: .utf8),
               let st = try? JSONDecoder().decode(StatusPayload.self, from: data) {
                self.desktopRunning = st.desktopRunning
            }
        }
    }

    func loadConfig() {
        AgentManagerRunner.run(["config", "get", "--json"]) { [weak self] code, stdout, _ in
            guard let self, code == 0, let data = stdout.data(using: .utf8),
                  let payload = try? JSONDecoder().decode(ConfigPayload.self, from: data) else { return }
            self.appConfig = payload.config
            self.configureTimer()
            self.onHotkeysChanged?(payload.config.hotkeys)
        }
    }

    func loadClaudeHookStatus() {
        AgentManagerRunner.run(["hook", "claude", "status", "--json"]) { [weak self] code, stdout, _ in
            guard let self, code == 0, let data = stdout.data(using: .utf8),
                  let status = try? JSONDecoder().decode(ClaudeHookStatusPayload.self, from: data) else { return }
            self.claudeHookEnabled = status.enabled
        }
    }

    func setClaudeHookEnabled(_ enabled: Bool) {
        claudeHookBusy = true
        let action = enabled ? "enable" : "disable"
        AgentManagerRunner.run(["hook", "claude", action, "--json"]) { [weak self] code, stdout, stderr in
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
        AgentManagerRunner.run(["config", "set", key, value]) { [weak self] code, stdout, stderr in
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
        alertSnoozeUntil: String?? = nil,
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
            alertSnoozeUntil: alertSnoozeUntil ?? appConfig?.alertSnoozeUntil,
            hotkeys: hotkeys ?? appConfig?.hotkeys
        )
    }

    var activeSnoozeUntil: String? {
        let candidate = dashboard?.alertsSnoozedUntil ?? appConfig?.alertSnoozeUntil
        guard let date = parseISO8601Date(candidate), date > Date() else { return nil }
        return candidate
    }

    func snoozeAlerts(minutes: Int) {
        let until = ISO8601DateFormatter().string(from: Date().addingTimeInterval(TimeInterval(minutes * 60)))
        appConfig = copyConfig(alertSnoozeUntil: .some(until))
        updateConfig("alert-snooze", String(minutes))
        flashToast(minutes >= 60 ? "低额度通知已静音 \(minutes / 60)h" : "低额度通知已静音 \(minutes)m")
        refresh()
    }

    func clearAlertSnooze() {
        appConfig = copyConfig(alertSnoozeUntil: .some(nil))
        updateConfig("alert-snooze", "off")
        flashToast("已恢复低额度通知提醒")
        refresh()
    }

    func toggle30dTrend(_ agentId: String) {
        withAnimation(AMTheme.quickFade) {
            if expanded30dAgents.contains(agentId) {
                expanded30dAgents.remove(agentId)
            } else {
                expanded30dAgents.insert(agentId)
            }
        }
    }

    func cancelDraggingAgent() {
        if draggingAgentId != nil {
            draggingAgentId = nil
        }
    }

    func bestSwitchTarget(for agent: AgentReport) -> (alias: String, remaining: Double)? {
        let profiles = agent.profiles ?? agent.accountQuotas ?? []
        var best: (alias: String, remaining: Double)?
        for profile in profiles where !profile.isActive {
            let exact = profile.windows.filter { $0.source == "exact" && $0.disabled != true }
            let vals = exact.compactMap { win -> Double? in
                if let r = win.remainingPercent { return r }
                if let u = win.usedPercent { return max(0, 100 - u) }
                return nil
            }
            guard let minRem = vals.min() else { continue }
            if best == nil || minRem > best!.remaining {
                best = (profile.alias, minRem)
            }
        }
        return best
    }

    func switchBest(agentId: String) {
        guard !isSwitching else { return }
        isSwitching = true
        switchingTarget = "\(agentId)/best"
        errorMessage = nil
        onStatusBarUpdate?("arrow.triangle.2.circlepath", "Agent Manager · 正在为 \(agentName(agentId)) 切换至最充裕账号...")

        AgentManagerRunner.run(["switch", "best", "--agent", agentId, "--json"]) { [weak self] code, _, stderr in
            guard let self else { return }
            self.isSwitching = false
            self.switchingTarget = nil
            if code == 0 {
                self.flashToast("已为 \(self.agentName(agentId)) 切换至最充裕账号")
                self.refresh(forceQuota: true)
            } else {
                let err = stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                self.errorMessage = err.isEmpty ? "智能切换失败 (exit \(code))" : err
                self.updateMenuBarTitle()
            }
        }
    }

    func hotkeyConflictWarning(for target: String) -> String? {
        let toggleSpec = (appConfig?.hotkeys?.togglePanel ?? "").trimmingCharacters(in: .whitespaces).lowercased()
        let switchSpec = (appConfig?.hotkeys?.switchAntigravity ?? "").trimmingCharacters(in: .whitespaces).lowercased()
        if !toggleSpec.isEmpty && toggleSpec == switchSpec {
            return target == "toggle" || target == "switch" ? "与另一组快捷键冲突，请调整" : nil
        }
        return nil
    }

    func checkForUpdates() {
        guard updateState != .checking else { return }
        updateState = .checking
        guard let url = URL(string: "https://api.github.com/repos/CalicoX/agent-manager/releases/latest") else {
            updateState = .failed(message: "无效的更新地址")
            return
        }
        var request = URLRequest(url: url)
        request.timeoutInterval = 10
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("AgentManager/\(appVersionString)", forHTTPHeaderField: "User-Agent")

        URLSession.shared.dataTask(with: request) { [weak self] data, response, error in
            DispatchQueue.main.async {
                guard let self else { return }
                if let error {
                    self.updateState = .failed(message: "检查失败: \(error.localizedDescription)")
                    return
                }
                if let http = response as? HTTPURLResponse, http.statusCode != 200 {
                    self.updateState = .failed(message: "请求失败 (HTTP \(http.statusCode))")
                    return
                }
                guard let data,
                      let release = try? JSONDecoder().decode(GitHubReleasePayload.self, from: data) else {
                    self.updateState = .failed(message: "无法解析 Release 信息")
                    return
                }
                let cmp = compareSemVer(appVersionString, release.tagName)
                if cmp == .orderedAscending {
                    self.updateState = .updateAvailable(latest: release.tagName, url: release.htmlUrl)
                } else {
                    self.updateState = .upToDate(current: "v\(appVersionString)")
                }
            }
        }.resume()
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
        withAnimation(AMTheme.quickFade) {
            appConfig = copyConfig(hiddenAgentIds: list)
        }
        updateConfig("hidden-agents", list.isEmpty ? "none" : list.joined(separator: ","))
    }

    func toggleAgentCollapsed(_ agentId: String) {
        var ids = Set(appConfig?.collapsedAgentIds ?? [])
        if ids.contains(agentId) { ids.remove(agentId) } else { ids.insert(agentId) }
        let list = Array(ids)
        withAnimation(AMTheme.quickFade) {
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
        withAnimation(AMTheme.quickFade) {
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
        withAnimation(AMTheme.quickFade) {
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

        AgentManagerRunner.run(["toggle", "--agent", agentId, "--json"]) { [weak self] code, _, stderr in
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

        AgentManagerRunner.run(["switch", alias, "--agent", agentId, "--json"]) { [weak self] code, _, stderr in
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

        AgentManagerRunner.run(["rollback", "--agent", agentId]) { [weak self] code, _, stderr in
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
        withAnimation(AMTheme.quickFade) {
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
        withAnimation(AMTheme.quickFade) {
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
        withAnimation(AMTheme.quickFade) {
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
        AgentManagerRunner.run(args) { [weak self] code, _, stderr in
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

        let cmd = AgentManagerRunner.resolveCommand()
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
            AgentManagerRunner.run(["list", "--agent", agentId, "--json"]) { [weak self] code, stdout, _ in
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
        withAnimation(AMTheme.quickFade) {
            accountSheetMode = .none
            editingAlias = nil
            pendingDelete = PendingDelete(agentId: agentId, alias: alias)
        }
    }

    func cancelDeleteAccount() {
        withAnimation(AMTheme.quickFade) {
            pendingDelete = nil
        }
    }

    func confirmDeleteAccount() {
        guard let target = pendingDelete else { return }
        withAnimation(AMTheme.quickFade) {
            pendingDelete = nil
        }
        removeAccount(agentId: target.agentId, alias: target.alias)
    }

    private func removeAccount(agentId: String, alias: String) {
        guard !isSwitching, !isAddingAccount else { return }
        isSwitching = true
        AgentManagerRunner.run(["remove", alias, "--agent", agentId]) { [weak self] code, _, stderr in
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
        withAnimation(AMTheme.quickFade) {
            editingAgentId = agentId
            editingAlias = profile.alias
            editEmail = profile.email ?? ""
            editNote = profile.note ?? ""
            accountSheetMode = .none
            pendingDelete = nil
        }
    }

    func cancelEdit() {
        withAnimation(AMTheme.quickFade) {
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
        AgentManagerRunner.run(args) { [weak self] code, _, stderr in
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
        withAnimation(AMTheme.quickFade) {
            successToast = msg
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
            if self?.successToast == msg {
                withAnimation(AMTheme.quickFade) {
                    self?.successToast = nil
                }
            }
        }
    }
}

