import fs from "node:fs";
import path from "node:path";
import { getTelemetryDir, writeJsonAtomic } from "../../config.ts";
import type {
  DailyUsagePoint,
  QuotaWindow,
  SagyConfig,
  TokenUsageStats,
} from "../../types.ts";
import {
  buildEmptyDailyTrend,
  buildQuotaWindow,
  estimateTokenCostUsd,
  localDateKey,
} from "../reset-calc.ts";

export interface ScanEnvironment {
  homeDir: string;
  sagyDir: string;
  config: SagyConfig;
  nowMs: number;
  pathDirs: string[];
  applicationsDirs: string[];
  checkLiveCliAuth: boolean;
  /** Whether to query live `agy usage --json` (uses short cache unless forceRefreshQuota is true) */
  checkLiveQuota?: boolean;
  forceRefreshQuota?: boolean;
}

export const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000;
export const FIVE_HOURS_MS = 5 * 3600 * 1000;
export const MAX_JSONL_FILE_BYTES = 50 * 1024 * 1024;
export const THIRTY_DAYS_MS = 30 * 24 * 3600 * 1000;

export function findExecutable(names: string[], pathDirs: string[]): string | undefined {
  for (const name of names) {
    for (const dir of pathDirs) {
      if (!dir) continue;
      const candidate = path.join(dir, name);
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        const stat = fs.statSync(candidate);
        if (stat.isFile()) return candidate;
      } catch {
        // keep searching
      }
    }
  }
  return undefined;
}

export interface DiscoveredApp {
  name: string;
  lowerName: string;
  appPath: string;
}

export function listInstalledMacApps(appDirs: string[]): DiscoveredApp[] {
  const results: DiscoveredApp[] = [];
  const seen = new Set<string>();

  function scanDir(dir: string, depth: number): void {
    if (!fs.existsSync(dir)) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      if (entry.name.endsWith(".app")) {
        const key = fullPath.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          results.push({
            name: entry.name,
            lowerName: entry.name.toLowerCase(),
            appPath: fullPath,
          });
        }
      } else if (depth === 0 && entry.isDirectory() && !entry.name.startsWith(".")) {
        // Also scan 1 subdirectory level under /Applications (e.g. /Applications/AI/)
        scanDir(fullPath, 1);
      }
    }
  }

  for (const dir of appDirs) {
    scanDir(dir, 0);
  }
  return results;
}

export function findMacApp(
  patterns: string[],
  discoveredApps: DiscoveredApp[],
): string | undefined {
  for (const pattern of patterns) {
    const lowerPattern = pattern.toLowerCase();
    if (lowerPattern.endsWith("*")) {
      const prefix = lowerPattern.slice(0, -1);
      const match = discoveredApps.find((app) => app.lowerName.startsWith(prefix));
      if (match) return match.appPath;
    } else {
      const match = discoveredApps.find((app) => app.lowerName === lowerPattern);
      if (match) return match.appPath;
    }
  }
  return undefined;
}

export function findExistingDir(candidates: string[]): string | undefined {
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

export function findIdeExtension(homeDir: string, prefixes: string[]): string | undefined {
  const extRoots = [
    path.join(homeDir, ".vscode", "extensions"),
    path.join(homeDir, ".vscode-insiders", "extensions"),
    path.join(homeDir, ".cursor", "extensions"),
    path.join(homeDir, ".windsurf", "extensions"),
    path.join(homeDir, ".antigravity", "extensions"),
  ];
  for (const root of extRoots) {
    if (!fs.existsSync(root)) continue;
    let entries: string[];
    try {
      entries = fs.readdirSync(root);
    } catch {
      continue;
    }
    for (const prefix of prefixes) {
      const lower = prefix.toLowerCase();
      const match = entries.find((e) => e.toLowerCase().startsWith(lower));
      if (match) return path.join(root, match);
    }
  }
  return undefined;
}

export function collectRecentFiles(
  rootDir: string,
  opts: {
    extensions: string[];
    cutoffMs: number;
    maxDepth?: number;
    maxFiles?: number;
  },
): Array<{ filePath: string; mtimeMs: number; size: number }> {
  const results: Array<{ filePath: string; mtimeMs: number; size: number }> = [];
  if (!fs.existsSync(rootDir)) return results;

  const maxDepth = opts.maxDepth ?? 6;
  const maxFiles = opts.maxFiles ?? 2000;

  function walk(dir: string, depth: number): void {
    if (depth > maxDepth || results.length >= maxFiles) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (results.length >= maxFiles) break;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === ".git") continue;
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        if (!opts.extensions.some((ext) => entry.name.endsWith(ext))) continue;
        try {
          const stat = fs.statSync(fullPath);
          if (stat.mtimeMs >= opts.cutoffMs) {
            results.push({ filePath: fullPath, mtimeMs: stat.mtimeMs, size: stat.size });
          }
        } catch {
          // ignore unreadable files
        }
      }
    }
  }

  walk(rootDir, 0);
  results.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return results;
}

export function addTokens(
  target: TokenUsageStats,
  delta: { input: number; output: number; cacheRead: number; cacheWrite: number },
): void {
  target.inputTokens += delta.input;
  target.outputTokens += delta.output;
  target.cacheReadTokens += delta.cacheRead;
  target.cacheWriteTokens += delta.cacheWrite;
  target.totalTokens += delta.input + delta.output + delta.cacheRead + delta.cacheWrite;
  target.turns += 1;
}

export function readTelemetryJson<T>(sagyDir: string, agentId: string): T | null {
  const filePath = path.join(getTelemetryDir(sagyDir), `${agentId}.json`);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

export function writeTelemetryJson(sagyDir: string, agentId: string, data: unknown): void {
  const dir = getTelemetryDir(sagyDir);
  try {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const filePath = path.join(dir, `${agentId}.json`);
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpPath, filePath);
  } catch {
    // non-fatal cache write failure
  }
}

export function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.length > 0) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export interface CachedQuotaWindow {
  label: string;
  usedPercent?: number;
  resetsAt?: string;
  resetsInText?: string;
  disabled?: boolean;
  detail?: string;
}

export interface AccountCacheEntry {
  updatedAt?: string;
  planNote?: string;
  accountEmail?: string;
  windows?: CachedQuotaWindow[];
}

export interface AccountsTelemetryFile {
  accounts: Record<string, AccountCacheEntry>;
}

function parseQuotaLabelParts(label: string): { group: string; window: string } {
  const parts = label.split("·");
  if (parts.length >= 2) {
    return {
      group: parts[0].trim().toLowerCase(),
      window: parts.slice(1).join("·").trim().toLowerCase(),
    };
  }
  return {
    group: "",
    window: label.trim().toLowerCase(),
  };
}

function isWeeklyWindowKind(winKind: string): boolean {
  return (
    winKind === "7d" ||
    winKind.includes("weekly") ||
    winKind.includes("seven_day") ||
    winKind.includes("week")
  );
}

function isDisabledDueToWeeklyLimit(w: CachedQuotaWindow, winKind: string): boolean {
  if (w.resetsInText === "周额度已用尽") return true;
  if (w.detail && /weekly|周额度/i.test(w.detail)) return true;
  // Fallback for cached 5h/24h buckets disabled without a specific non-weekly reason
  if ((winKind === "5h" || winKind === "24h") && !w.detail) return true;
  return false;
}

export function hydrateCachedWindowsGeneric(
  cachedWindows: CachedQuotaWindow[] | undefined,
  nowMs: number,
): QuotaWindow[] {
  if (!cachedWindows?.length) return [];

  // Track groups whose weekly (7d) window has already passed its reset time,
  // so sibling 5h buckets disabled due to weekly exhaustion also recover.
  const resetWeeklyByGroup = new Map<string, number>();
  for (const w of cachedWindows) {
    if (w.disabled) continue;
    const { group, window: winKind } = parseQuotaLabelParts(w.label);
    if (!isWeeklyWindowKind(winKind)) continue;
    const resetsAtMs = parseTimestampMs(w.resetsAt);
    if (resetsAtMs !== null && resetsAtMs <= nowMs) {
      resetWeeklyByGroup.set(group, resetsAtMs);
    }
  }

  return cachedWindows.map((w) => {
    const resetsAtMs = parseTimestampMs(w.resetsAt) ?? undefined;
    if (w.disabled) {
      const { group, window: winKind } = parseQuotaLabelParts(w.label);
      const siblingWeeklyResetMs = isDisabledDueToWeeklyLimit(w, winKind)
        ? resetWeeklyByGroup.get(group)
        : undefined;
      const effectiveResetMs =
        resetsAtMs !== undefined && resetsAtMs <= nowMs ? resetsAtMs : siblingWeeklyResetMs;
      if (effectiveResetMs !== undefined) {
        return {
          label: w.label,
          usedPercent: 0,
          remainingPercent: 100,
          resetsAt: new Date(effectiveResetMs).toISOString(),
          resetsInSeconds: 0,
          resetsInText: "已重置",
          source: "exact" as const,
        };
      }
      return {
        label: w.label,
        disabled: true,
        resetsAt: resetsAtMs !== undefined ? new Date(resetsAtMs).toISOString() : undefined,
        resetsInText: w.resetsInText ?? "周额度已用尽",
        detail: w.detail,
        source: "exact" as const,
      };
    }
    if (resetsAtMs !== undefined && resetsAtMs <= nowMs) {
      return {
        label: w.label,
        usedPercent: 0,
        remainingPercent: 100,
        resetsAt: new Date(resetsAtMs).toISOString(),
        resetsInSeconds: 0,
        resetsInText: "已重置",
        source: "exact" as const,
      };
    }
    const win = buildQuotaWindow({
      label: w.label,
      usedPercent: w.usedPercent,
      resetsAtMs,
      nowMs,
      source: "exact",
    });
    if (!win.resetsInText && w.resetsInText) {
      win.resetsInText = w.resetsInText;
    }
    return win;
  });
}

export function readAccountsTelemetry(sagyDir: string, agentId: string): AccountsTelemetryFile {
  const loaded = readTelemetryJson<AccountsTelemetryFile>(sagyDir, `${agentId}-accounts`);
  if (loaded?.accounts && typeof loaded.accounts === "object") {
    return loaded;
  }
  return { accounts: {} };
}

export function saveAccountTelemetryWindows(
  sagyDir: string,
  agentId: string,
  aliasKey: string,
  windows: QuotaWindow[],
  nowMs: number,
  extra?: { planNote?: string; accountEmail?: string },
): void {
  const exactWindows = windows.filter((w) => w.source === "exact");
  if (exactWindows.length === 0) return;
  const file = readAccountsTelemetry(sagyDir, agentId);
  file.accounts[aliasKey] = {
    updatedAt: new Date(nowMs).toISOString(),
    planNote: extra?.planNote ?? file.accounts[aliasKey]?.planNote,
    accountEmail: extra?.accountEmail ?? file.accounts[aliasKey]?.accountEmail,
    windows: exactWindows.map((w) => ({
      label: w.label,
      usedPercent: w.usedPercent,
      resetsAt: w.resetsAt,
      resetsInText: w.resetsInText,
      disabled: w.disabled,
      detail: w.detail,
    })),
  };
  writeTelemetryJson(sagyDir, `${agentId}-accounts`, file);
}

export function createDailyTrendAccumulator(nowMs: number) {
  const points = buildEmptyDailyTrend(nowMs, 30);
  const byDate = new Map<string, DailyUsagePoint>(points.map((p) => [p.date, p]));
  return {
    add(
      tsMs: number,
      delta: { input: number; output: number; cacheRead: number; cacheWrite: number },
      agentId: string,
    ): void {
      const point = byDate.get(localDateKey(tsMs));
      if (!point) return;
      const total = delta.input + delta.output + delta.cacheRead + delta.cacheWrite;
      point.totalTokens += total;
      point.turns += 1;
      if (total > 0) {
        const fakeStats: TokenUsageStats = {
          inputTokens: delta.input,
          outputTokens: delta.output,
          cacheReadTokens: delta.cacheRead,
          cacheWriteTokens: delta.cacheWrite,
          totalTokens: total,
          turns: 1,
          sessions: 1,
        };
        point.estimatedCostUsd =
          Math.round(((point.estimatedCostUsd ?? 0) + estimateTokenCostUsd(agentId, fakeStats)) * 1000) /
          1000;
      }
    },
    finalize(): DailyUsagePoint[] | undefined {
      const last7 = points.slice(-7);
      return last7.some((p) => p.turns > 0 || p.totalTokens > 0) ? last7 : undefined;
    },
    finalize30(): DailyUsagePoint[] | undefined {
      return points.some((p) => p.turns > 0 || p.totalTokens > 0) ? points : undefined;
    },
  };
}

export function finalizeUsageBuckets(
  buckets: {
    last5h: TokenUsageStats;
    today: TokenUsageStats;
    last7d: TokenUsageStats;
  },
  agentId?: string,
): AgentUsageReport["usage"] {
  const attachCost = (s: TokenUsageStats): TokenUsageStats => {
    if (!agentId || s.totalTokens <= 0) return s;
    const cost = estimateTokenCostUsd(agentId, s);
    return cost > 0 ? { ...s, estimatedCostUsd: cost } : s;
  };
  const usage: AgentUsageReport["usage"] = {};
  if (buckets.last5h.turns > 0 || buckets.last5h.sessions > 0) usage.last5h = attachCost(buckets.last5h);
  if (buckets.today.turns > 0 || buckets.today.sessions > 0) usage.today = attachCost(buckets.today);
  if (buckets.last7d.turns > 0 || buckets.last7d.sessions > 0) usage.last7d = attachCost(buckets.last7d);
  return usage;
}


export function extractEmailFromJsonFile(filePath: string, maxDepth = 4): string | undefined {
  if (!fs.existsSync(filePath)) return undefined;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile() || stat.size > 512 * 1024) return undefined;
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    const visit = (val: unknown, depth: number): string | undefined => {
      if (depth > maxDepth || !val || typeof val !== "object") return undefined;
      if (Array.isArray(val)) {
        for (const item of val) {
          const found = visit(item, depth + 1);
          if (found) return found;
        }
        return undefined;
      }
      const obj = val as Record<string, unknown>;
      for (const k of ["email", "account_email", "emailAddress", "email_address", "accountEmail", "cachedEmail", "userEmail", "login"]) {
        const v = obj[k];
        if (typeof v === "string" && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v.trim())) {
          return v.trim();
        }
      }
      for (const child of Object.values(obj)) {
        const found = visit(child, depth + 1);
        if (found) return found;
      }
      return undefined;
    };
    return visit(raw, 0);
  } catch {
    return undefined;
  }
}
