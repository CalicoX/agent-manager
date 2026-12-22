import AppKit
import SwiftUI
import UniformTypeIdentifiers

// MARK: - Settings View

struct SettingsView: View {
    @ObservedObject var store: AgentManagerStore

    var body: some View {
        VStack(spacing: 0) {
            VStack(spacing: 0) {
                HStack(spacing: 8) {
                    Button {
                        withAnimation(AMTheme.navFade) {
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
                        withAnimation(AMTheme.quickEase) {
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
                .animation(AMTheme.quickFade, value: store.pendingDelete)
                .animation(AMTheme.quickFade, value: store.editingAlias)
                .animation(AMTheme.quickFade, value: store.accountSheetMode)
                .animation(AMTheme.quickEase, value: store.settingsTab)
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
                    Text("低额度通知静音").font(.system(size: 12.5))
                    Spacer(minLength: 8)
                    if let until = store.activeSnoozeUntil, let dt = parseISO8601Date(until) {
                        Button("恢复（至 \(Self.shortClockFormatter.string(from: dt))）") {
                            store.clearAlertSnooze()
                        }
                        .controlSize(.small)
                    } else {
                        HStack(spacing: 5) {
                            Button("1h") { store.snoozeAlerts(minutes: 60) }
                                .controlSize(.small)
                            Button("4h") { store.snoozeAlerts(minutes: 240) }
                                .controlSize(.small)
                        }
                    }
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
                HotkeyRecorderRow(
                    label: "唤起/隐藏面板",
                    spec: store.appConfig?.hotkeys?.togglePanel ?? "ctrl+opt+s",
                    isRecording: store.recordingHotkeyTarget == "toggle",
                    conflictWarning: store.hotkeyConflictWarning(for: "toggle"),
                    onStartRecording: {
                        store.recordingHotkeyTarget = store.recordingHotkeyTarget == "toggle" ? nil : "toggle"
                    },
                    onClear: {
                        store.recordingHotkeyTarget = nil
                        store.setHotkeyToggle("")
                    }
                )

                HotkeyRecorderRow(
                    label: "切 AGY 下一号",
                    spec: store.appConfig?.hotkeys?.switchAntigravity ?? "ctrl+opt+a",
                    isRecording: store.recordingHotkeyTarget == "switch",
                    conflictWarning: store.hotkeyConflictWarning(for: "switch"),
                    onStartRecording: {
                        store.recordingHotkeyTarget = store.recordingHotkeyTarget == "switch" ? nil : "switch"
                    },
                    onClear: {
                        store.recordingHotkeyTarget = nil
                        store.setHotkeySwitch("")
                    }
                )

                Text("支持任意 ⌃/⌥/⇧/⌘ + 字母/数字/F1-F12/Space 组合，Esc 取消录制。")
                    .font(.system(size: 10))
                    .foregroundColor(.secondary.opacity(0.78))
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
                                    ? AMTheme.accentBlue.opacity(0.12)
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
                            .contextMenu {
                                Button("置顶 \(agent.name)") {
                                    store.moveAgent(agent.id, direction: Int.min)
                                }
                                Button("上移") {
                                    store.moveAgent(agent.id, direction: -1)
                                }
                                Button("下移") {
                                    store.moveAgent(agent.id, direction: 1)
                                }
                            }
                            .animation(AMTheme.quickEase, value: store.draggingAgentId)
                        }
                    }
                    .animation(AMTheme.quickFade, value: store.appConfig?.agentOrder)
                    .onDrop(of: [UTType.text], delegate: AgentContainerDropDelegate(store: store))
                }
            }

            settingsGroup("版本与更新") {
                HStack(spacing: 8) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text("当前版本 v\(appVersionString)")
                            .font(.system(size: 12.5, weight: .medium))
                        updateStatusLabel
                    }
                    Spacer()
                    if case .updateAvailable(_, let url) = store.updateState, let targetURL = URL(string: url) {
                        Button("前往下载") {
                            NSWorkspace.shared.open(targetURL)
                        }
                        .controlSize(.small)
                        .buttonStyle(.borderedProminent)
                    } else {
                        Button(store.updateState == .checking ? "检查中..." : "检查更新") {
                            store.checkForUpdates()
                        }
                        .controlSize(.small)
                        .disabled(store.updateState == .checking)
                    }
                }
            }

            Text("凭证快照保存于 macOS Keychain；全局快捷键通过 Carbon 注册，无需辅助功能权限。")
                .font(.system(size: 10.5))
                .foregroundColor(.secondary.opacity(0.8))
                .fixedSize(horizontal: false, vertical: true)
                .padding(.horizontal, 2)
        }
    }

    private static let shortClockFormatter: DateFormatter = {
        let df = DateFormatter()
        df.dateFormat = "HH:mm"
        return df
    }()

    @ViewBuilder
    private var updateStatusLabel: some View {
        switch store.updateState {
        case .idle:
            Text("从 GitHub Releases 检查最新版本")
                .font(.system(size: 10))
                .foregroundColor(.secondary)
        case .checking:
            Text("正在查询 GitHub Releases...")
                .font(.system(size: 10))
                .foregroundColor(.secondary)
        case .upToDate(let current):
            Text("已是最新版本（\(current)）")
                .font(.system(size: 10))
                .foregroundColor(AMTheme.ok)
        case .updateAvailable(let latest, _):
            Text("发现新版本 \(latest)")
                .font(.system(size: 10, weight: .medium))
                .foregroundColor(AMTheme.accentBlue)
        case .failed(let message):
            Text(message)
                .font(.system(size: 10))
                .foregroundColor(AMTheme.warn)
                .lineLimit(2)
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
        .background(AMTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: AMTheme.cardRadius, style: .continuous))
    }

    private var accountsTab: some View {
        VStack(alignment: .leading, spacing: 10) {
            if store.orderedInstalledAgents.isEmpty {
                Text("未检测到已安装的 Agent")
                    .font(.system(size: 11))
                    .foregroundColor(.secondary)
                    .padding(12)
                    .frame(maxWidth: .infinity, alignment: .leading)
                    .background(AMTheme.surface)
                    .clipShape(RoundedRectangle(cornerRadius: AMTheme.cardRadius, style: .continuous))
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
                        .foregroundColor(AMTheme.accentBlue)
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
                            .fill(profile.isActive ? AMTheme.ok : Color.secondary.opacity(0.3))
                            .frame(width: 6, height: 6)
                        VStack(alignment: .leading, spacing: 1) {
                            HStack(spacing: 4) {
                                Text(profile.alias)
                                    .font(.system(size: 12.5, weight: profile.isActive ? .semibold : .regular))
                                if profile.isActive {
                                    Text("当前")
                                        .font(.system(size: 10, weight: .medium))
                                        .foregroundColor(AMTheme.ok)
                                        .padding(.horizontal, 5)
                                        .padding(.vertical, 0.5)
                                        .background(AMTheme.ok.opacity(0.14))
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
        .background(AMTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: AMTheme.cardRadius, style: .continuous))
    }
}

// MARK: - Drag & Drop Reorder Delegates

struct AgentDropDelegate: DropDelegate {
    let targetId: String
    let store: AgentManagerStore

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
    let store: AgentManagerStore

    func dropUpdated(info: DropInfo) -> DropProposal? {
        DropProposal(operation: .move)
    }

    func performDrop(info: DropInfo) -> Bool {
        store.draggingAgentId = nil
        store.persistAgentOrder()
        return true
    }
}

