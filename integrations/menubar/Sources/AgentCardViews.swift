import SwiftUI

struct QuotaCellView: View {
    let win: QuotaWindow
    var dimmed: Bool = false

    private var isDisabled: Bool {
        win.disabled == true
    }

    private var remaining: Double? {
        if isDisabled { return nil }
        if let rem = win.remainingPercent { return min(100, max(0, rem)) }
        if let used = win.usedPercent { return min(100, max(0, 100 - used)) }
        return nil
    }

    var body: some View {
        let tint = remaining.map { AMTheme.colorForRemaining($0) } ?? .secondary
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .firstTextBaseline, spacing: 4) {
                Text(friendlyWindowLabel(win.label))
                    .font(.system(size: 11, weight: .medium))
                    .foregroundColor(isDisabled || dimmed ? .secondary : .primary.opacity(0.88))
                    .lineLimit(1)
                Spacer(minLength: 2)
                if isDisabled {
                    Text("已禁用")
                        .font(.system(size: 10.5, weight: .semibold))
                        .foregroundColor(.secondary.opacity(0.8))
                        .lineLimit(1)
                } else if let rem = remaining {
                    Text("剩余 \(String(format: "%.0f%%", rem))")
                        .font(.system(size: 11, weight: .semibold, design: .monospaced))
                        .foregroundColor(dimmed ? tint.opacity(0.75) : tint)
                        .lineLimit(1)
                }
            }

            if isDisabled {
                Capsule()
                    .fill(Color.primary.opacity(0.06))
                    .frame(height: 4.5)
            } else if let rem = remaining {
                GeometryReader { geo in
                    ZStack(alignment: .leading) {
                        Capsule()
                            .fill(Color.primary.opacity(0.09))
                        Capsule()
                            .fill(dimmed ? tint.opacity(0.55) : tint)
                            .frame(width: rem <= 0 ? 0 : max(4, geo.size.width * CGFloat(rem / 100.0)))
                            .animation(AMTheme.meterFade, value: rem)
                            .animation(AMTheme.quickEase, value: dimmed)
                    }
                }
                .frame(height: 4.5)
            }

            HStack(spacing: 4) {
                if isDisabled {
                    Text(win.resetsInText ?? "周额度已用尽")
                        .font(.system(size: 10))
                        .foregroundColor(.secondary.opacity(0.72))
                        .lineLimit(1)
                } else if let resetText = win.resetsInText, !resetText.isEmpty {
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
                        .foregroundColor(win.source == "estimated" ? AMTheme.warn : AMTheme.accentBlue)
                        .padding(.horizontal, 4)
                        .padding(.vertical, 0.5)
                        .background(
                            (win.source == "estimated" ? AMTheme.warn : AMTheme.accentBlue).opacity(0.14)
                        )
                        .clipShape(RoundedRectangle(cornerRadius: 3.5, style: .continuous))
                }
            }
        }
        .padding(.horizontal, 8)
        .padding(.vertical, 6.5)
        .background(Color.primary.opacity(isDisabled || dimmed ? 0.02 : 0.036))
        .clipShape(RoundedRectangle(cornerRadius: 7, style: .continuous))
        .help(win.detail ?? "")
    }
}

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
    let points7: [DailyUsagePoint]
    let points30: [DailyUsagePoint]?
    let show30d: Bool
    let onToggleRange: () -> Void

    private var activePoints: [DailyUsagePoint] {
        if show30d, let points30, !points30.isEmpty { return points30 }
        return points7
    }

    private var totalCost30: Double {
        activePoints.reduce(0) { $0 + ($1.estimatedCostUsd ?? 0) }
    }

    var body: some View {
        let points = activePoints
        let maxVal = max(1.0, points.map { Double($0.totalTokens > 0 ? $0.totalTokens : $0.turns) }.max() ?? 1.0)
        VStack(alignment: .leading, spacing: 4) {
            HStack(alignment: .center, spacing: 6) {
                Button(action: onToggleRange) {
                    HStack(spacing: 3) {
                        Text(show30d ? "30d 趋势" : "7d 趋势")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundColor(.secondary.opacity(0.85))
                        if let points30, points30.count > points7.count {
                            Image(systemName: "arrow.left.arrow.right")
                                .font(.system(size: 8.5, weight: .medium))
                                .foregroundColor(.secondary.opacity(0.65))
                        }
                    }
                    .padding(.horizontal, 5)
                    .padding(.vertical, 2)
                    .background(Color.primary.opacity(0.04))
                    .clipShape(RoundedRectangle(cornerRadius: 4, style: .continuous))
                }
                .buttonStyle(.plain)
                .disabled((points30?.count ?? 0) <= points7.count)
                .help("点击切换 7d / 30d 用量趋势")

                if show30d && totalCost30 > 0 {
                    Text(String(format: "≈$%.2f", totalCost30))
                        .font(.system(size: 9.5, design: .monospaced))
                        .foregroundColor(.secondary.opacity(0.75))
                }

                Spacer()
            }

            HStack(alignment: .bottom, spacing: show30d ? 2.5 : 6) {
                ForEach(Array(points.enumerated()), id: \.element.id) { idx, pt in
                    let isToday = idx == points.count - 1
                    let rawVal = Double(pt.totalTokens > 0 ? pt.totalTokens : pt.turns)
                    let height: CGFloat = rawVal <= 0 ? 3.5 : max(5.5, CGFloat(rawVal / maxVal) * 24.0)
                    VStack(spacing: 2.5) {
                        ZStack(alignment: .bottom) {
                            Capsule()
                                .fill(Color.primary.opacity(0.05))
                                .frame(width: show30d ? 6 : 9, height: 24)
                            Capsule()
                                .fill(
                                    rawVal <= 0
                                        ? Color.primary.opacity(0.11)
                                        : isToday
                                            ? AMTheme.accentBlue
                                            : AMTheme.accentBlue.opacity(0.45)
                                )
                                .frame(width: show30d ? 6 : 9, height: height)
                                .animation(AMTheme.meterFade, value: height)
                        }
                        if !show30d || idx % 5 == 0 || isToday {
                            Text(String(pt.date.suffix(2)))
                                .font(.system(size: show30d ? 8.5 : 9.5, design: .monospaced))
                                .foregroundColor(isToday ? .primary.opacity(0.85) : .secondary.opacity(0.7))
                        } else {
                            Text(" ")
                                .font(.system(size: 8.5))
                        }
                    }
                    .frame(maxWidth: .infinity)
                    .help("\(pt.date): \(pt.totalTokens > 0 ? "\(pt.totalTokens) tok" : "\(pt.turns) 轮")\(pt.estimatedCostUsd.map { String(format: " (≈$%.2f)", $0) } ?? "")")
                }
            }
        }
        .padding(.horizontal, 6)
        .padding(.top, 2)
    }
}

struct AgentRowCard: View {
    @ObservedObject var store: AgentManagerStore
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

    private var bestTarget: (alias: String, remaining: Double)? {
        store.bestSwitchTarget(for: agent)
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
                        MiniTrendChart(
                            points7: trend,
                            points30: agent.dailyTrend30,
                            show30d: store.expanded30dAgents.contains(agent.id),
                            onToggleRange: { store.toggle30dTrend(agent.id) }
                        )
                    } else if let trend30 = agent.dailyTrend30, !trend30.isEmpty {
                        MiniTrendChart(
                            points7: Array(trend30.suffix(7)),
                            points30: trend30,
                            show30d: store.expanded30dAgents.contains(agent.id),
                            onToggleRange: { store.toggle30dTrend(agent.id) }
                        )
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
        .background(AMTheme.surface)
        .clipShape(RoundedRectangle(cornerRadius: AMTheme.cardRadius, style: .continuous))
        .animation(AMTheme.quickFade, value: isCollapsed)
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
                        .animation(AMTheme.quickFade, value: isCollapsed)

                    Circle()
                        .fill(agent.installed ? AMTheme.ok : Color.gray.opacity(0.35))
                        .frame(width: 7.5, height: 7.5)

                    Text(agent.name)
                        .font(.system(size: 13.5, weight: .semibold))
                        .foregroundColor(.primary)
                        .lineLimit(1)

                    if isCollapsed, let active = profileList.first(where: { $0.isActive }) {
                        Text(active.alias)
                            .font(.system(size: 11, weight: .medium))
                            .foregroundColor(AMTheme.accentBlue)
                            .padding(.horizontal, 6)
                            .padding(.vertical, 1.5)
                            .background(AMTheme.accentBlue.opacity(0.13))
                            .clipShape(RoundedRectangle(cornerRadius: 4.5, style: .continuous))
                            .transition(.opacity)
                    }

                    Spacer(minLength: 4)

                    if !surfaceSummary.isEmpty {
                        Text(surfaceSummary)
                            .font(.system(size: 10.5, weight: .medium))
                            .foregroundColor(.secondary.opacity(0.78))
                    } else if let acct = agent.accountLabel, !acct.isEmpty {
                        Text(acct)
                            .font(.system(size: 10))
                            .foregroundColor(.secondary.opacity(0.78))
                            .lineLimit(1)
                            .truncationMode(.middle)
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
                            .foregroundColor(AMTheme.accentBlue)
                            .frame(width: 24, height: 24)
                            .background(AMTheme.accentBlue.opacity(0.12))
                            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
                    }
                    .buttonStyle(.plain)
                    .help("切换到下一个账号")
                    .disabled(store.isSwitching)
                }

                Menu {
                    if let best = bestTarget {
                        Button("智能切到最充裕账号（\(best.alias) · 剩余 \(Int(best.remaining))%）") {
                            store.switchBest(agentId: agent.id)
                        }
                    }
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
        let freshness = relativeTimeString(profile.updatedAt)
        return Button {
            if !profile.isActive {
                store.switchTo(agentId: agent.id, alias: profile.alias)
            }
        } label: {
            VStack(alignment: .leading, spacing: 6.5) {
                HStack(spacing: 6) {
                    Circle()
                        .fill(profile.isActive ? AMTheme.ok : Color.secondary.opacity(0.3))
                        .frame(width: 7, height: 7)
                    Text(profile.alias)
                        .font(.system(size: 12.5, weight: profile.isActive ? .semibold : .medium))
                        .foregroundColor(profile.isActive ? .primary : .secondary)
                        .lineLimit(1)
                    if profile.isActive {
                        Text("当前")
                            .font(.system(size: 10, weight: .medium))
                            .foregroundColor(AMTheme.ok)
                            .padding(.horizontal, 5)
                            .padding(.vertical, 1)
                            .background(AMTheme.ok.opacity(0.14))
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
                    if let freshness {
                        Text(freshness)
                            .font(.system(size: 9.5, design: .monospaced))
                            .foregroundColor(.secondary.opacity(0.65))
                    }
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
                    ? AMTheme.accentBlue.opacity(0.12)
                    : AMTheme.subSurface
            )
            .clipShape(RoundedRectangle(cornerRadius: AMTheme.subCardRadius, style: .continuous))
            .animation(AMTheme.quickEase, value: profile.isActive)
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
            Text(agent.accountLabel.map { "当前登录: \($0)" } ?? "尚未保存账号快照")
                .font(.system(size: 11))
                .foregroundColor(.secondary.opacity(0.85))
                .lineLimit(1)
                .truncationMode(.middle)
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
            .foregroundColor(AMTheme.accentBlue)
            .padding(.horizontal, 9)
            .padding(.vertical, 4)
            .background(AMTheme.accentBlue.opacity(0.13))
            .clipShape(RoundedRectangle(cornerRadius: 6, style: .continuous))
            .buttonStyle(.plain)
            .disabled(store.isSwitching || store.isAddingAccount)
        }
        .padding(.top, 2)
    }
}
