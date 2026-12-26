import AppKit
import SwiftUI

struct PopoverRootView: View {
    @ObservedObject var store: AgentManagerStore

    var body: some View {
        VStack(spacing: 0) {
            headerBar
                .background(HeightReader { store.updateHeightMetric(header: $0) })
            Divider().opacity(0.6)

            Group {
                if let err = store.errorMessage {
                    bannerView(text: err, color: AMTheme.danger, icon: "exclamationmark.triangle.fill") {
                        withAnimation(AMTheme.quickFade) {
                            store.errorMessage = nil
                        }
                    }
                    .transition(.opacity)
                } else if let toast = store.successToast {
                    bannerView(text: toast, color: AMTheme.ok, icon: "checkmark.circle.fill") {
                        withAnimation(AMTheme.quickFade) {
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
            .animation(AMTheme.quickFade, value: store.errorMessage)
            .animation(AMTheme.quickFade, value: store.successToast)
            .animation(AMTheme.quickFade, value: store.showingSettings)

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
                        .animation(AMTheme.quickFade, value: store.pendingDelete)
                        .animation(AMTheme.quickFade, value: store.editingAlias)
                        .animation(AMTheme.quickFade, value: store.accountSheetMode)
                    }
                    .frame(maxHeight: .infinity)
                    .transition(.opacity)
                }
            }
            .frame(maxHeight: .infinity)
            .clipped()
            .animation(AMTheme.navFade, value: store.showingSettings)
            .onChangeCompat(of: store.showingSettings) {
                store.emitDesiredPanelHeight()
            }

            Divider().opacity(0.6)
            footerBar
                .background(HeightReader { store.updateHeightMetric(footer: $0) })
        }
        .frame(width: AMTheme.panelWidth)
        .frame(maxHeight: .infinity)
    }

    private var headerIcon: some View {
        Group {
            if store.dashboard?.hasLowQuota == true {
                ZStack {
                    RoundedRectangle(cornerRadius: 9, style: .continuous)
                        .fill(
                            LinearGradient(
                                colors: [AMTheme.warn, AMTheme.danger],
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
                Button {
                    store.refresh(forceQuota: true, manual: true)
                } label: {
                    Group {
                        if store.isManualRefreshing {
                            ProgressView()
                                .controlSize(.small)
                                .scaleEffect(0.72)
                        } else {
                            Image(systemName: "arrow.clockwise")
                                .font(.system(size: 13, weight: .medium))
                                .foregroundColor(.secondary)
                        }
                    }
                    .frame(width: 28, height: 28)
                    .background(
                        store.isManualRefreshing
                            ? AMTheme.accentBlue.opacity(0.14)
                            : Color.primary.opacity(0.045)
                    )
                    .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
                    .animation(AMTheme.quickEase, value: store.isManualRefreshing)
                }
                .buttonStyle(.plain)
                .help(store.isManualRefreshing ? "正在刷新状态与用量..." : "刷新状态与用量")

                IconActionButton(
                    systemName: store.showingSettings ? "gearshape.fill" : "gearshape",
                    helpText: "设置",
                    isActive: store.showingSettings
                ) {
                    withAnimation(AMTheme.navFade) {
                        store.showingSettings.toggle()
                    }
                    if store.showingSettings {
                        store.loadClaudeHookStatus()
                    } else {
                        store.recordingHotkeyTarget = nil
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
        HStack(spacing: 6) {
            Image(systemName: "exclamationmark.triangle.fill")
                .font(.system(size: 10.5))
                .foregroundColor(AMTheme.warn)
            Text(alert.message)
                .font(.system(size: 10.5))
                .lineLimit(1)
            Spacer(minLength: 4)
            if store.activeSnoozeUntil == nil {
                Menu {
                    Button("静音 1 小时") { store.snoozeAlerts(minutes: 60) }
                    Button("静音 4 小时") { store.snoozeAlerts(minutes: 240) }
                    Button("静音 24 小时") { store.snoozeAlerts(minutes: 1440) }
                } label: {
                    Image(systemName: "bell.slash")
                        .font(.system(size: 10))
                        .foregroundColor(.secondary)
                        .padding(3)
                }
                .menuStyle(.borderlessButton)
                .menuIndicator(.hidden)
                .fixedSize()
                .help("临时静音低额度通知")
            } else {
                Button("已静音") {
                    store.clearAlertSnooze()
                }
                .font(.system(size: 9.5, weight: .medium))
                .foregroundColor(.secondary)
                .buttonStyle(.plain)
                .help("点击恢复通知")
            }
            if let suggested = alert.suggestedAlias {
                Button("切到 \(suggested)") {
                    store.switchTo(agentId: alert.agentId, alias: suggested)
                }
                .controlSize(.mini)
                .buttonStyle(.borderedProminent)
                .tint(AMTheme.warn)
                .disabled(store.isSwitching)
            }
        }
        .padding(.horizontal, 12)
        .padding(.vertical, 6.5)
        .background(AMTheme.warn.opacity(0.11))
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
                .background(AMTheme.surface)
                .clipShape(RoundedRectangle(cornerRadius: AMTheme.cardRadius, style: .continuous))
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
                .fill(store.dashboard?.hasLowQuota == true ? AMTheme.warn : AMTheme.ok)
                .frame(width: 7, height: 7)
            Text(
                store.isSwitching
                    ? "正在切换..."
                    : store.isManualRefreshing
                        ? "正在刷新额度..."
                        : store.dashboard?.hasLowQuota == true
                            ? (store.activeSnoozeUntil != nil ? "额度预警（已静音）" : "额度预警")
                            : "运行正常"
            )
            .font(.system(size: 11.5))
            .foregroundColor(.secondary)

            Spacer()

            if let gen = store.dashboard?.generatedAt {
                Text(shortClockTime(gen))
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
}
