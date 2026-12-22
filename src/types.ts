export interface KeychainSlotConfig {
  id: string;
  service: string;
  account: string;
  optional?: boolean;
}

export interface SqliteKeySyncConfig {
  dbPath: string;
  table: string;
  keyColumn: string;
  valueColumn: string;
  keys: string[];
}

export interface DesktopConfig {
  appName: string;
  processNames: string[];
  quitTimeoutMs: number;
  autoRestart: boolean;
  syncFiles: string[];
  syncSqlite: SqliteKeySyncConfig[];
}

export interface AgentResetRule {
  kind: "rolling_hours" | "daily_utc" | "weekly" | "monthly";
  hours?: number;
  weekday?: number;
  dayOfMonth?: number;
  hour?: number;
  minute?: number;
  label?: string;
}

export interface HotkeyConfig {
  togglePanel?: string;
  switchAntigravity?: string;
}

export interface SagyConfig {
  version: number;
  vaultServicePrefix: string;
  notifications: boolean;
  refreshIntervalSeconds: number;
  hiddenAgentIds: string[];
  agentOrder?: string[];
  collapsedAgentIds?: string[];
  quotaAlertsEnabled?: boolean;
  lowQuotaAlertPercent?: number;
  alertSnoozeUntil?: string;
  hotkeys?: HotkeyConfig;
  keychainSlots: KeychainSlotConfig[];
  desktop: DesktopConfig;
  agentResets: Record<string, AgentResetRule>;
}

export interface ProfileMeta {
  alias: string;
  email?: string;
  note?: string;
  createdAt: string;
  updatedAt: string;
  lastUsedAt?: string;
}

export interface AgentProfileState {
  activeAlias: string | null;
  previousAlias: string | null;
  profiles: ProfileMeta[];
}

export interface ProfilesStore {
  version: number;
  agents: Record<string, AgentProfileState>;
}

export interface EncodedSecret {
  encoding: "utf8" | "hex";
  value: string;
}

export interface SqliteSnapshotEntry {
  dbPath: string;
  table: string;
  keyColumn: string;
  valueColumn: string;
  key: string;
  exists: boolean;
  value: string | null;
}

export interface FileSnapshotEntry {
  path: string;
  exists: boolean;
  contentBase64: string | null;
  mode?: number;
}

export interface AccountSnapshot {
  version: number;
  capturedAt: string;
  slots: Record<string, EncodedSecret | null>;
  files: FileSnapshotEntry[];
  sqlite: SqliteSnapshotEntry[];
}

export type ResetSource = "exact" | "estimated" | "configured" | "unknown";

export interface QuotaWindow {
  label: string;
  usedPercent?: number;
  remainingPercent?: number;
  resetsAt?: string;
  resetsInSeconds?: number;
  resetsInText?: string;
  disabled?: boolean;
  source: ResetSource;
  detail?: string;
}

export interface TokenUsageStats {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  totalTokens: number;
  turns: number;
  sessions: number;
  estimatedCostUsd?: number;
}

export interface DailyUsagePoint {
  date: string;
  totalTokens: number;
  turns: number;
  estimatedCostUsd?: number;
}

export interface QuotaAlert {
  kind: "low" | "recovered";
  agentId: string;
  agentName: string;
  alias?: string;
  label: string;
  remainingPercent?: number;
  suggestedAlias?: string;
  title: string;
  message: string;
}

export interface AgentAccountQuota {
  alias: string;
  email?: string;
  note?: string;
  isActive: boolean;
  updatedAt?: string;
  windows: QuotaWindow[];
  planNote?: string;
}

export interface AgentUsageReport {
  id: string;
  name: string;
  category: "cli" | "desktop" | "ide" | "hybrid";
  installed: boolean;
  surfaces: {
    cliPath?: string;
    appPath?: string;
    extensionPath?: string;
    configDir?: string;
  };
  accountLabel?: string;
  authStatus?: "authenticated" | "unauthenticated" | "unknown";
  usage: {
    last5h?: TokenUsageStats;
    today?: TokenUsageStats;
    last7d?: TokenUsageStats;
  };
  dailyTrend?: DailyUsagePoint[];
  dailyTrend30?: DailyUsagePoint[];
  windows: QuotaWindow[];
  supportsAutoLogin?: boolean;
  loginHint?: string;
  previousAlias?: string | null;
  /** Unified per-account summary for every agent */
  profiles?: AgentAccountQuota[];
  /** Legacy Antigravity per-account quota breakdown */
  accountQuotas?: AgentAccountQuota[];
  lastActivityAt?: string;
  notes: string[];
}

export interface UsageDashboard {
  generatedAt: string;
  activeAgyAlias: string | null;
  agyProfiles: ProfileMeta[];
  installedCount: number;
  totalScanned: number;
  hasLowQuota?: boolean;
  alertsSnoozedUntil?: string | null;
  alerts?: QuotaAlert[];
  agents: AgentUsageReport[];
}
