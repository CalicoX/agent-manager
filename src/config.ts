import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentProfileState, ProfilesStore, SagyConfig } from "./types.ts";

export function expandHome(inputPath: string, homeDir = os.homedir()): string {
  if (inputPath === "~") return homeDir;
  if (inputPath.startsWith("~/")) {
    return path.join(homeDir, inputPath.slice(2));
  }
  return inputPath;
}

export const DEFAULT_CONFIG_DIRNAME = "agent-manager";
export const LEGACY_CONFIG_DIRNAME = "sagy";
export const DEFAULT_VAULT_SERVICE_PREFIX = "agent-manager.profile";
export const LEGACY_VAULT_SERVICE_PREFIX = "sagy.profile";

function migrateLegacyConfigDir(targetDir: string, legacyDir: string): void {
  if (fs.existsSync(targetDir) || !fs.existsSync(legacyDir)) return;
  try {
    fs.cpSync(legacyDir, targetDir, { recursive: true, preserveTimestamps: true });
    fs.chmodSync(targetDir, 0o700);
  } catch {
    // non-fatal: caller will proceed and create target dir on write
  }
}

export function getSagyDir(env = process.env, homeDir = os.homedir()): string {
  if (env.AGENT_MANAGER_HOME && env.AGENT_MANAGER_HOME.trim().length > 0) {
    return expandHome(env.AGENT_MANAGER_HOME.trim(), homeDir);
  }
  if (env.SAGY_HOME && env.SAGY_HOME.trim().length > 0) {
    return expandHome(env.SAGY_HOME.trim(), homeDir);
  }
  const xdgConfig = env.XDG_CONFIG_HOME?.trim();
  const baseDir = xdgConfig ? expandHome(xdgConfig, homeDir) : path.join(homeDir, ".config");
  const targetDir = path.join(baseDir, DEFAULT_CONFIG_DIRNAME);
  const legacyDir = path.join(baseDir, LEGACY_CONFIG_DIRNAME);
  migrateLegacyConfigDir(targetDir, legacyDir);
  return targetDir;
}

export function getConfigPath(sagyDir = getSagyDir()): string {
  return path.join(sagyDir, "config.json");
}

export function getProfilesPath(sagyDir = getSagyDir()): string {
  return path.join(sagyDir, "profiles.json");
}

export function getTelemetryDir(sagyDir = getSagyDir()): string {
  return path.join(sagyDir, "telemetry");
}

export function createDefaultConfig(): SagyConfig {
  return {
    version: 1,
    vaultServicePrefix: DEFAULT_VAULT_SERVICE_PREFIX,
    notifications: true,
    refreshIntervalSeconds: 60,
    hiddenAgentIds: [],
    agentOrder: [],
    collapsedAgentIds: [],
    quotaAlertsEnabled: true,
    lowQuotaAlertPercent: 15,
    hotkeys: {
      togglePanel: "ctrl+opt+s",
      switchAntigravity: "ctrl+opt+a",
    },
    keychainSlots: [
      {
        id: "unified",
        service: "gemini",
        account: "antigravity-unified",
      },
      {
        id: "legacy",
        service: "gemini",
        account: "antigravity",
        optional: true,
      },
    ],
    desktop: {
      appName: "Antigravity",
      processNames: ["Antigravity"],
      quitTimeoutMs: 8000,
      autoRestart: true,
      syncFiles: [],
      syncSqlite: [],
    },
    agentResets: {
      antigravity: {
        kind: "rolling_hours",
        hours: 5,
        label: "5h 滚动配额（本地活动推算，可在 config.json 自定义）",
      },
      "github-copilot": {
        kind: "monthly",
        dayOfMonth: 1,
        hour: 0,
        minute: 0,
        label: "每月 1 日重置",
      },
      "gemini-cli": {
        kind: "daily_utc",
        hour: 7,
        minute: 0,
        label: "每日配额重置（PT 00:00 / UTC 07:00）",
      },
    },
  };
}

export function ensureDirSecure(dirPath: string): void {
  fs.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
}

export function writeJsonAtomic(filePath: string, data: unknown): void {
  ensureDirSecure(path.dirname(filePath));
  const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  fs.renameSync(tmpPath, filePath);
}

export function loadConfig(sagyDir = getSagyDir()): SagyConfig {
  const defaults = createDefaultConfig();
  const configPath = getConfigPath(sagyDir);
  if (!fs.existsSync(configPath)) {
    return defaults;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(configPath, "utf8")) as Partial<SagyConfig>;
    return {
      ...defaults,
      ...raw,
      refreshIntervalSeconds:
        typeof raw.refreshIntervalSeconds === "number" && raw.refreshIntervalSeconds > 0
          ? raw.refreshIntervalSeconds
          : defaults.refreshIntervalSeconds,
      hiddenAgentIds: Array.isArray(raw.hiddenAgentIds) ? raw.hiddenAgentIds : defaults.hiddenAgentIds,
      agentOrder: Array.isArray(raw.agentOrder) ? raw.agentOrder : defaults.agentOrder,
      collapsedAgentIds: Array.isArray(raw.collapsedAgentIds)
        ? raw.collapsedAgentIds
        : defaults.collapsedAgentIds,
      quotaAlertsEnabled:
        typeof raw.quotaAlertsEnabled === "boolean"
          ? raw.quotaAlertsEnabled
          : defaults.quotaAlertsEnabled,
      lowQuotaAlertPercent:
        typeof raw.lowQuotaAlertPercent === "number" && raw.lowQuotaAlertPercent > 0
          ? Math.max(5, Math.min(80, Math.round(raw.lowQuotaAlertPercent)))
          : defaults.lowQuotaAlertPercent,
      hotkeys: {
        ...defaults.hotkeys,
        ...(raw.hotkeys ?? {}),
      },
      keychainSlots:
        Array.isArray(raw.keychainSlots) && raw.keychainSlots.length > 0
          ? raw.keychainSlots
          : defaults.keychainSlots,
      desktop: {
        ...defaults.desktop,
        ...(raw.desktop ?? {}),
        processNames:
          Array.isArray(raw.desktop?.processNames) && raw.desktop.processNames.length > 0
            ? raw.desktop.processNames
            : defaults.desktop.processNames,
        syncFiles: Array.isArray(raw.desktop?.syncFiles)
          ? raw.desktop.syncFiles
          : defaults.desktop.syncFiles,
        syncSqlite: Array.isArray(raw.desktop?.syncSqlite)
          ? raw.desktop.syncSqlite
          : defaults.desktop.syncSqlite,
      },
      agentResets: {
        ...defaults.agentResets,
        ...(raw.agentResets ?? {}),
      },
    };
  } catch (error) {
    throw new Error(
      `配置文件解析失败 (${configPath}): ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function saveConfig(config: SagyConfig, sagyDir = getSagyDir()): void {
  writeJsonAtomic(getConfigPath(sagyDir), config);
}

export function emptyAgentProfileState(): AgentProfileState {
  return {
    activeAlias: null,
    previousAlias: null,
    profiles: [],
  };
}

export function normalizeAgentProfileState(raw: unknown): AgentProfileState {
  const obj = (raw ?? {}) as Partial<AgentProfileState>;
  return {
    activeAlias: typeof obj.activeAlias === "string" ? obj.activeAlias : null,
    previousAlias: typeof obj.previousAlias === "string" ? obj.previousAlias : null,
    profiles: Array.isArray(obj.profiles) ? obj.profiles : [],
  };
}

function parseStore(raw: Record<string, unknown>): ProfilesStore {
  if (raw.agents && typeof raw.agents === "object" && !Array.isArray(raw.agents)) {
    const agents: Record<string, AgentProfileState> = {};
    for (const [agentId, state] of Object.entries(raw.agents as Record<string, unknown>)) {
      agents[agentId] = normalizeAgentProfileState(state);
    }
    return { version: 2, agents };
  }

  // Legacy v1 store: top-level profiles belonged to Antigravity.
  const agents: Record<string, AgentProfileState> = {
    antigravity: normalizeAgentProfileState({
      activeAlias: raw.activeAlias,
      previousAlias: raw.previousAlias,
      profiles: raw.profiles,
    }),
  };
  return { version: 2, agents };
}

export function loadProfiles(sagyDir = getSagyDir()): ProfilesStore {
  const profilesPath = getProfilesPath(sagyDir);
  if (!fs.existsSync(profilesPath)) {
    return { version: 2, agents: {} };
  }
  const raw = JSON.parse(fs.readFileSync(profilesPath, "utf8")) as Record<string, unknown>;
  return parseStore(raw);
}

export function saveProfiles(store: ProfilesStore, sagyDir = getSagyDir()): void {
  writeJsonAtomic(getProfilesPath(sagyDir), { version: 2, agents: store.agents });
}

export function getAgentProfiles(store: ProfilesStore, agentId: string): AgentProfileState {
  return store.agents[agentId] ?? emptyAgentProfileState();
}

export function setAgentProfiles(
  store: ProfilesStore,
  agentId: string,
  state: AgentProfileState,
): void {
  store.agents[agentId] = state;
}
