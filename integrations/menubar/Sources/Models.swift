import Foundation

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
    let disabled: Bool?
    let source: String
    let detail: String?

    var id: String { "\(label)-\(source)-\(resetsAt ?? "")" }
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

    var id: String { "\(agentId)-\(alias ?? "_")-\(label)-\(kind)" }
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
    let dailyTrend30: [DailyUsagePoint]?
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
    let alertsSnoozedUntil: String?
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
    let alertSnoozeUntil: String?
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

struct GitHubReleasePayload: Decodable {
    let tagName: String
    let htmlUrl: String
    let name: String?

    enum CodingKeys: String, CodingKey {
        case tagName = "tag_name"
        case htmlUrl = "html_url"
        case name
    }
}

enum UpdateCheckState: Equatable {
    case idle
    case checking
    case upToDate(current: String)
    case updateAvailable(latest: String, url: String)
    case failed(message: String)
}
