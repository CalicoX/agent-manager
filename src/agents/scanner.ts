import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAgentProfiles, getSagyDir, loadProfiles } from "../config.ts";
import type { AgentUsageReport, SagyConfig, UsageDashboard } from "../types.ts";
import { getBuiltinAccountSpec } from "./account-adapters.ts";
import { evaluateQuotaAlerts } from "./quota-alerts.ts";
import { collectAntigravity } from "./scanners/antigravity.ts";
import { collectClaudeCode } from "./scanners/claude-code.ts";
import { collectCodex } from "./scanners/codex.ts";
import {
  hydrateCachedWindowsGeneric,
  listInstalledMacApps,
  readAccountsTelemetry,
  type ScanEnvironment,
} from "./scanners/common.ts";
import { collectGeminiCli } from "./scanners/gemini-cli.ts";
import { collectOpenCode } from "./scanners/opencode.ts";
import { AGENT_SPECS, collectSpecAgent } from "./scanners/spec-agents.ts";

export type { ScanEnvironment } from "./scanners/common.ts";
export { parseAgyUsageJsonOutput } from "./scanners/antigravity.ts";

function collectVersionedBinDirs(rootDir: string, suffixParts: string[]): string[] {
  if (!fs.existsSync(rootDir)) return [];
  try {
    return fs
      .readdirSync(rootDir)
      .sort()
      .reverse()
      .map((ver) => path.join(rootDir, ver, ...suffixParts))
      .filter((p) => fs.existsSync(p));
  } catch {
    return [];
  }
}

export function buildMacSearchPathDirs(homeDir: string, pathEnv?: string): string[] {
  const dirs = [
    ...(pathEnv ? pathEnv.split(path.delimiter) : []),
    "/opt/homebrew/bin",
    "/opt/homebrew/sbin",
    "/usr/local/bin",
    "/usr/bin",
    "/bin",
    path.join(homeDir, ".local", "bin"),
    path.join(homeDir, ".bun", "bin"),
    path.join(homeDir, ".cargo", "bin"),
    path.join(homeDir, "go", "bin"),
    path.join(homeDir, ".volta", "bin"),
    path.join(homeDir, ".npm-global", "bin"),
    path.join(homeDir, ".pnpm-global", "bin"),
    path.join(homeDir, "Library", "pnpm"),
    path.join(homeDir, ".asdf", "shims"),
    path.join(homeDir, ".local", "share", "mise", "shims"),
    path.join(homeDir, ".pyenv", "shims"),
    path.join(homeDir, ".claude", "local"),
    path.join(homeDir, ".opencode", "bin"),
    path.join(homeDir, ".amp", "bin"),
    path.join(homeDir, ".codeium", "windsurf", "bin"),
    path.join(homeDir, ".lmstudio", "bin"),
    ...collectVersionedBinDirs(path.join(homeDir, ".nvm", "versions", "node"), ["bin"]),
    ...collectVersionedBinDirs(path.join(homeDir, ".fnm", "node-versions"), [
      "installation",
      "bin",
    ]),
  ];

  // Deduplicate while preserving order
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const d of dirs) {
    if (!d || seen.has(d)) continue;
    seen.add(d);
    unique.push(d);
  }
  return unique;
}

export function createDefaultScanEnv(
  config: SagyConfig,
  overrides?: Partial<ScanEnvironment>,
): ScanEnvironment {
  const homeDir = overrides?.homeDir ?? os.homedir();
  const sagyDir = overrides?.sagyDir ?? getSagyDir(process.env, homeDir);
  const pathDirs = overrides?.pathDirs ?? buildMacSearchPathDirs(homeDir, process.env.PATH);
  const applicationsDirs = overrides?.applicationsDirs ?? [
    "/Applications",
    path.join(homeDir, "Applications"),
  ];

  return {
    homeDir,
    sagyDir,
    config,
    nowMs: overrides?.nowMs ?? Date.now(),
    pathDirs,
    applicationsDirs,
    checkLiveCliAuth: overrides?.checkLiveCliAuth ?? true,
    checkLiveQuota: overrides?.checkLiveQuota ?? true,
    forceRefreshQuota: overrides?.forceRefreshQuota ?? false,
  };
}

export function scanAllAgents(env: ScanEnvironment): UsageDashboard {
  const store = loadProfiles(env.sagyDir);
  const apps = listInstalledMacApps(env.applicationsDirs);

  const agents: AgentUsageReport[] = [
    collectAntigravity(env, apps),
    collectClaudeCode(env, apps),
    collectCodex(env, apps),
    collectGeminiCli(env),
    collectOpenCode(env, apps),
    ...AGENT_SPECS.map((spec) => collectSpecAgent(spec, env, apps)),
  ];

  const agyState = getAgentProfiles(store, "antigravity");

  for (const agent of agents) {
    const state = getAgentProfiles(store, agent.id);
    const adapterSpec = getBuiltinAccountSpec(agent.id);
    agent.supportsAutoLogin =
      agent.id === "antigravity" || Boolean(adapterSpec?.login?.login?.length);
    agent.loginHint = adapterSpec?.login?.hint;
    agent.previousAlias = state.previousAlias;

    // Load unified per-account cached windows for any agent that records them.
    const accountsCache = readAccountsTelemetry(env.sagyDir, agent.id).accounts;
    const quotaByAlias = new Map(
      (agent.accountQuotas ?? []).map((entry) => [entry.alias, entry]),
    );

    const sortedProfiles = [...state.profiles].sort((a, b) => {
      if (a.alias === state.activeAlias) return -1;
      if (b.alias === state.activeAlias) return 1;
      return 0;
    });

    agent.profiles = sortedProfiles.map((profile) => {
      const isActive = profile.alias === state.activeAlias;
      const quota = quotaByAlias.get(profile.alias);
      const cached = accountsCache[profile.alias];
      const cachedWindows = hydrateCachedWindowsGeneric(cached?.windows, env.nowMs);
      const resolvedWindows =
        quota && quota.windows.length > 0
          ? quota.windows
          : isActive && agent.windows.length > 0
            ? agent.windows
            : cachedWindows;
      return {
        alias: profile.alias,
        email: profile.email ?? quota?.email ?? cached?.accountEmail,
        note: profile.note,
        isActive,
        updatedAt: quota?.updatedAt ?? cached?.updatedAt ?? profile.updatedAt,
        windows: resolvedWindows,
        planNote: quota?.planNote ?? cached?.planNote,
      };
    });

    if (
      !agent.accountQuotas &&
      agent.profiles.length > 0 &&
      agent.profiles.some((p) => p.windows.length > 0)
    ) {
      agent.accountQuotas = agent.profiles;
    }
  }

  // Apply custom agent ordering from config.json when present.
  const customOrder = env.config.agentOrder ?? [];
  if (customOrder.length > 0) {
    const rank = new Map(customOrder.map((id, idx) => [id, idx]));
    const baseIndex = new Map(agents.map((a, idx) => [a.id, idx]));
    agents.sort((a, b) => {
      const ra = rank.has(a.id) ? rank.get(a.id)! : customOrder.length + (baseIndex.get(a.id) ?? 0);
      const rb = rank.has(b.id) ? rank.get(b.id)! : customOrder.length + (baseIndex.get(b.id) ?? 0);
      return ra - rb;
    });
  }

  const alertEval = evaluateQuotaAlerts(agents, env.config, env.sagyDir, {
    persist: false,
    nowMs: env.nowMs,
  });

  const installedCount = agents.filter((a) => a.installed).length;

  return {
    generatedAt: new Date(env.nowMs).toISOString(),
    activeAgyAlias: agyState.activeAlias,
    agyProfiles: agyState.profiles,
    installedCount,
    totalScanned: agents.length,
    hasLowQuota: alertEval.hasLowQuota,
    alertsSnoozedUntil: alertEval.snoozedUntil,
    alerts: alertEval.alerts,
    agents,
  };
}
