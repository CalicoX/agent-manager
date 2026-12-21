import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { getAgentProfiles, getSagyDir, getTelemetryDir, loadProfiles } from "../config.ts";
import type {
  AgentAccountQuota,
  AgentUsageReport,
  DailyUsagePoint,
  QuotaWindow,
  SagyConfig,
  TokenUsageStats,
  UsageDashboard,
} from "../types.ts";
import { getBuiltinAccountSpec } from "./account-adapters.ts";
import { evaluateQuotaAlerts } from "./quota-alerts.ts";
import {
  buildEmptyDailyTrend,
  buildQuotaWindow,
  computeConfiguredReset,
  computeRollingBlockReset,
  emptyTokenStats,
  estimateTokenCostUsd,
  localDateKey,
  startOfLocalDayMs,
} from "./reset-calc.ts";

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

const SEVEN_DAYS_MS = 7 * 24 * 3600 * 1000;
const FIVE_HOURS_MS = 5 * 3600 * 1000;
const MAX_JSONL_FILE_BYTES = 50 * 1024 * 1024;

function findExecutable(names: string[], pathDirs: string[]): string | undefined {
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

interface DiscoveredApp {
  name: string;
  lowerName: string;
  appPath: string;
}

function listInstalledMacApps(appDirs: string[]): DiscoveredApp[] {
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

function findMacApp(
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

function findExistingDir(candidates: string[]): string | undefined {
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return undefined;
}

function findIdeExtension(homeDir: string, prefixes: string[]): string | undefined {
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

function collectRecentFiles(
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

function addTokens(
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

function readTelemetryJson<T>(sagyDir: string, agentId: string): T | null {
  const filePath = path.join(getTelemetryDir(sagyDir), `${agentId}.json`);
  if (!fs.existsSync(filePath)) return null;
  try {
    return JSON.parse(fs.readFileSync(filePath, "utf8")) as T;
  } catch {
    return null;
  }
}

function writeTelemetryJson(sagyDir: string, agentId: string, data: unknown): void {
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

function shortenAgyGroupName(raw: string): string {
  const s = raw.trim();
  const lower = s.toLowerCase();
  if (lower.includes("gemini")) return "Gemini";
  if (lower.includes("claude") && lower.includes("gpt")) return "Claude/GPT";
  if (lower.includes("claude")) return "Claude";
  if (lower.includes("gpt") || lower.includes("openai")) return "GPT";
  return s.length > 14 ? s.slice(0, 14) : s;
}

function normalizeAgyBucketLabel(bucket: Record<string, unknown>, groupPrefix?: string): string {
  const rawWin = String(bucket.window ?? bucket.id ?? bucket.label ?? bucket.name ?? "").toLowerCase();
  let shortWin = rawWin;
  if (rawWin.includes("five_hour") || rawWin === "5h" || rawWin.includes("5_hour") || rawWin.includes("5-hour")) {
    shortWin = "5h";
  } else if (rawWin.includes("weekly") || rawWin === "7d" || rawWin.includes("seven_day") || rawWin.includes("week")) {
    shortWin = "7d";
  } else if (rawWin.includes("daily") || rawWin === "24h" || rawWin === "1d") {
    shortWin = "24h";
  } else if (rawWin.includes("month")) {
    shortWin = "monthly";
  } else if (!shortWin) {
    shortWin = "quota";
  }
  return groupPrefix ? `${groupPrefix} · ${shortWin}` : shortWin;
}

export function parseAgyUsageJsonOutput(
  rawText: string,
  nowMs: number,
): { windows: QuotaWindow[]; planNote?: string; accountEmail?: string } | null {
  const trimmed = rawText.trim();
  if (!trimmed) return null;

  // Handle either single JSON object or stream-json/extra preamble lines.
  let parsed: Record<string, unknown> | null = null;
  try {
    parsed = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    const lines = trimmed.split("\n").reverse();
    for (const line of lines) {
      const t = line.trim();
      if (!t.startsWith("{")) continue;
      try {
        parsed = JSON.parse(t) as Record<string, unknown>;
        break;
      } catch {
        // continue
      }
    }
  }
  if (!parsed) return null;

  const commandObj = parsed.command as Record<string, unknown> | undefined;
  const data = (commandObj?.data ?? parsed.data ?? parsed) as Record<string, unknown>;
  if (!data || typeof data !== "object") return null;

  const windows: QuotaWindow[] = [];

  const extractBucket = (bucket: Record<string, unknown>, groupPrefix?: string): void => {
    const label = normalizeAgyBucketLabel(bucket, groupPrefix);

    const remFrac = bucket.remaining_fraction ?? bucket.remainingFraction;
    const usedFrac = bucket.used_fraction ?? bucket.usedFraction;
    const usedPctRaw = bucket.used_percent ?? bucket.usedPercent ?? bucket.used_percentage ?? bucket.usedPercentage;
    const remPctRaw = bucket.remaining_percent ?? bucket.remainingPercent ?? bucket.remaining_percentage ?? bucket.remainingPercentage;

    let usedPercent: number | undefined;
    if (typeof usedPctRaw === "number" && Number.isFinite(usedPctRaw)) {
      usedPercent = usedPctRaw;
    } else if (typeof remPctRaw === "number" && Number.isFinite(remPctRaw)) {
      usedPercent = 100 - remPctRaw;
    } else if (typeof usedFrac === "number" && Number.isFinite(usedFrac)) {
      usedPercent = usedFrac * 100;
    } else if (typeof remFrac === "number" && Number.isFinite(remFrac)) {
      usedPercent = (1 - remFrac) * 100;
    }

    const resetRaw =
      bucket.reset_time ??
      bucket.resetTime ??
      bucket.resets_at ??
      bucket.resetsAt ??
      bucket.next_reset;
    const parsedResetMs = parseTimestampMs(resetRaw);
    // Antigravity uses Unix epoch 1970-01-01T00:00:00Z for idle/unused 100% buckets.
    const isEpochPlaceholder = parsedResetMs !== null && parsedResetMs < Date.UTC(2020, 0, 1);

    if (isEpochPlaceholder) {
      const win = buildQuotaWindow({
        label,
        usedPercent,
        nowMs,
        source: "exact",
      });
      win.resetsInText = usedPercent === 0 ? "未使用（满额）" : "待激活";
      windows.push(win);
      return;
    }

    windows.push(
      buildQuotaWindow({
        label,
        usedPercent,
        resetsAtMs: parsedResetMs ?? undefined,
        nowMs,
        source: "exact",
      }),
    );
  };

  const groups = data.groups as Array<Record<string, unknown>> | undefined;
  if (Array.isArray(groups) && groups.length > 0) {
    const multiGroup = groups.length > 1;
    for (const group of groups) {
      const buckets = group.buckets as Array<Record<string, unknown>> | undefined;
      if (!Array.isArray(buckets)) continue;
      const prefix = multiGroup
        ? shortenAgyGroupName(String(group.description ?? group.name ?? group.id ?? ""))
        : undefined;
      for (const bucket of buckets) {
        if (bucket && typeof bucket === "object") {
          extractBucket(bucket, prefix);
        }
      }
    }
  } else {
    // Support alternative flat structures: data.buckets / data.five_hour / data.weekly
    const flatBuckets = data.buckets as Array<Record<string, unknown>> | undefined;
    if (Array.isArray(flatBuckets)) {
      for (const bucket of flatBuckets) {
        if (bucket && typeof bucket === "object") extractBucket(bucket);
      }
    }
    const fiveHour = (data.five_hour ?? data.fiveHour) as Record<string, unknown> | undefined;
    if (fiveHour && typeof fiveHour === "object") {
      extractBucket({ ...fiveHour, window: "5h" });
    }
    const weekly = (data.weekly ?? data.seven_day ?? data.sevenDay) as
      | Record<string, unknown>
      | undefined;
    if (weekly && typeof weekly === "object") {
      extractBucket({ ...weekly, window: "7d" });
    }
  }

  // Preserve original model group order, while placing 5h above 7d within each group.
  const groupOrder = new Map<string, number>();
  for (const w of windows) {
    const g = w.label.includes("·") ? w.label.split("·")[0].trim() : "";
    if (!groupOrder.has(g)) groupOrder.set(g, groupOrder.size);
  }
  windows.sort((a, b) => {
    const groupA = a.label.includes("·") ? a.label.split("·")[0].trim() : "";
    const groupB = b.label.includes("·") ? b.label.split("·")[0].trim() : "";
    const orderDiff = (groupOrder.get(groupA) ?? 0) - (groupOrder.get(groupB) ?? 0);
    if (orderDiff !== 0) return orderDiff;
    const rank = (lbl: string) => (lbl.includes("5h") ? 0 : lbl.includes("7d") ? 1 : 2);
    return rank(a.label) - rank(b.label);
  });

  const planRaw = data.plan ?? data.tier ?? data.plan_name ?? data.planName;
  const planNote = typeof planRaw === "string" && planRaw.trim() ? `套餐: ${planRaw.trim()}` : undefined;
  const emailRaw = data.email ?? data.account_email ?? data.accountEmail;
  const accountEmail = typeof emailRaw === "string" && emailRaw.trim() ? emailRaw.trim() : undefined;

  if (windows.length === 0 && !planNote) {
    return null;
  }
  return { windows, planNote, accountEmail };
}

function queryAgyUsageLive(cliPath: string, nowMs: number): {
  windows: QuotaWindow[];
  planNote?: string;
  accountEmail?: string;
} | null {
  const res = spawnSync(cliPath, ["usage", "--json"], {
    encoding: "utf8",
    timeout: 8000,
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (res.status !== 0 || !res.stdout) {
    return null;
  }
  return parseAgyUsageJsonOutput(res.stdout, nowMs);
}

function parseTimestampMs(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw)) {
    return raw > 1e12 ? raw : raw * 1000;
  }
  if (typeof raw === "string" && raw.length > 0) {
    const parsed = Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

interface CachedQuotaWindow {
  label: string;
  usedPercent?: number;
  resetsAt?: string;
  resetsInText?: string;
}

interface AccountCacheEntry {
  updatedAt?: string;
  planNote?: string;
  accountEmail?: string;
  windows?: CachedQuotaWindow[];
}

interface AccountsTelemetryFile {
  accounts: Record<string, AccountCacheEntry>;
}

function hydrateCachedWindowsGeneric(
  cachedWindows: CachedQuotaWindow[] | undefined,
  nowMs: number,
): QuotaWindow[] {
  if (!cachedWindows?.length) return [];
  return cachedWindows.map((w) => {
    const resetsAtMs = parseTimestampMs(w.resetsAt) ?? undefined;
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

function readAccountsTelemetry(sagyDir: string, agentId: string): AccountsTelemetryFile {
  const loaded = readTelemetryJson<AccountsTelemetryFile>(sagyDir, `${agentId}-accounts`);
  if (loaded?.accounts && typeof loaded.accounts === "object") {
    return loaded;
  }
  return { accounts: {} };
}

function saveAccountTelemetryWindows(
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
    })),
  };
  writeTelemetryJson(sagyDir, `${agentId}-accounts`, file);
}

function createDailyTrendAccumulator(nowMs: number) {
  const points = buildEmptyDailyTrend(nowMs, 7);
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
      return points.some((p) => p.turns > 0 || p.totalTokens > 0) ? points : undefined;
    },
  };
}

function finalizeUsageBuckets(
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

// ---------------------------------------------------------------------------
// 1. Antigravity (agy CLI + Antigravity App / IDE)
// ---------------------------------------------------------------------------
function collectAntigravity(env: ScanEnvironment, apps: DiscoveredApp[]): AgentUsageReport {
  const cliPath = findExecutable(["agy"], env.pathDirs);
  const appPath = findMacApp(["Antigravity.app", "Antigravity IDE.app", "Antigravity*"], apps);
  const configDir = findExistingDir([
    path.join(env.homeDir, ".gemini", "antigravity-cli"),
    path.join(env.homeDir, "Library", "Application Support", "Antigravity"),
  ]);
  // Strictly require an actual installed CLI binary or .app bundle.
  const installed = Boolean(cliPath || appPath);

  const store = loadProfiles(env.sagyDir);
  const agyState = getAgentProfiles(store, "antigravity");
  const activeProfile = agyState.profiles.find((p) => p.alias === agyState.activeAlias);
  const accountLabel = activeProfile
    ? activeProfile.email
      ? `${activeProfile.alias} (${activeProfile.email})`
      : activeProfile.alias
    : undefined;

  let authStatus: AgentUsageReport["authStatus"] = "unknown";
  if (cliPath && env.checkLiveCliAuth) {
    const res = spawnSync(cliPath, ["login", "--status"], {
      timeout: 2000,
      stdio: "ignore",
    });
    if (res.status === 0) authStatus = "authenticated";
    else if (res.status === 1) authStatus = "unauthenticated";
  }

  const notes: string[] = [];
  const windows: QuotaWindow[] = [];
  const activityTimestamps: number[] = [];
  let lastActivityMs = 0;

  const brainDir = path.join(env.homeDir, ".gemini", "antigravity-cli", "brain");
  const todayStart = startOfLocalDayMs(env.nowMs);
  const cutoff7d = env.nowMs - SEVEN_DAYS_MS;
  const cutoff5h = env.nowMs - FIVE_HOURS_MS;

  const last5h = emptyTokenStats();
  const today = emptyTokenStats();
  const last7d = emptyTokenStats();
  const dailyAcc = createDailyTrendAccumulator(env.nowMs);
  const sessions5h = new Set<string>();
  const sessionsToday = new Set<string>();
  const sessions7d = new Set<string>();

  if (installed && fs.existsSync(brainDir)) {
    const logs = collectRecentFiles(brainDir, {
      extensions: [".jsonl"],
      cutoffMs: cutoff7d,
      maxDepth: 5,
      maxFiles: 500,
    });

    for (const file of logs) {
      if (file.mtimeMs > lastActivityMs) lastActivityMs = file.mtimeMs;
      const rel = path.relative(brainDir, file.filePath);
      const sessionId = rel.split(path.sep)[0] || file.filePath;
      if (file.size > MAX_JSONL_FILE_BYTES) {
        notes.push(`跳过超大日志文件 (${path.basename(file.filePath)})`);
        continue;
      }

      let content: string;
      try {
        content = fs.readFileSync(file.filePath, "utf8");
      } catch {
        continue;
      }

      for (const line of content.split("\n")) {
        if (!line.trim()) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const ts =
          parseTimestampMs(obj.timestamp) ??
          parseTimestampMs(obj.createdAt) ??
          parseTimestampMs(obj.time) ??
          file.mtimeMs;
        if (ts < cutoff7d) continue;
        activityTimestamps.push(ts);
        if (ts > lastActivityMs) lastActivityMs = ts;

        const usageObj = (obj.usage ??
          (obj.metadata as Record<string, unknown> | undefined)?.usage ??
          (obj.message as Record<string, unknown> | undefined)?.usage) as
          | Record<string, unknown>
          | undefined;

        const delta = {
          input:
            Number(
              usageObj?.input_tokens ?? usageObj?.inputTokens ?? usageObj?.promptTokenCount ?? 0,
            ) || 0,
          output:
            Number(
              usageObj?.output_tokens ??
                usageObj?.outputTokens ??
                usageObj?.candidatesTokenCount ??
                0,
            ) || 0,
          cacheRead:
            Number(usageObj?.cache_read_input_tokens ?? usageObj?.cachedContentTokenCount ?? 0) ||
            0,
          cacheWrite: Number(usageObj?.cache_creation_input_tokens ?? 0) || 0,
        };

        const role = String(obj.role ?? obj.type ?? "").toLowerCase();
        const isTurn =
          delta.input + delta.output > 0 ||
          role === "assistant" ||
          role === "model" ||
          role === "model_response";

        if (isTurn) {
          addTokens(last7d, delta);
          dailyAcc.add(ts, delta, "antigravity");
          sessions7d.add(sessionId);
          if (ts >= todayStart) {
            addTokens(today, delta);
            sessionsToday.add(sessionId);
          }
          if (ts >= cutoff5h) {
            addTokens(last5h, delta);
            sessions5h.add(sessionId);
          }
        }
      }
    }
  }

  last5h.sessions = sessions5h.size;
  today.sessions = sessionsToday.size;
  last7d.sessions = sessions7d.size;

  interface AgyCachedWindow {
    label: string;
    usedPercent?: number;
    resetsAt?: string;
    resetsInText?: string;
  }

  interface AgyAccountCacheEntry {
    updatedAt?: string;
    planNote?: string;
    accountEmail?: string;
    windows?: AgyCachedWindow[];
  }

  interface AgyAccountsTelemetryFile {
    accounts: Record<string, AgyAccountCacheEntry>;
  }

  interface AgyLegacyTelemetryCache {
    updatedAt?: string;
    activeAlias?: string | null;
    planNote?: string;
    accountEmail?: string;
    windows?: AgyCachedWindow[];
  }

  const hydrateCachedWindows = (
    cachedWindows: AgyCachedWindow[] | undefined,
    nowMs: number,
  ): QuotaWindow[] => {
    if (!cachedWindows?.length) return [];
    return cachedWindows.map((w) => {
      const resetsAtMs = parseTimestampMs(w.resetsAt) ?? undefined;
      if (resetsAtMs !== undefined && resetsAtMs <= nowMs) {
        // Cached window has already passed its reset timestamp!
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
  };

  let resolvedExactQuota = false;
  let detectedEmail: string | undefined;
  let accountQuotas: AgentAccountQuota[] | undefined;

  if (installed) {
    const accountsFile =
      readTelemetryJson<AgyAccountsTelemetryFile>(env.sagyDir, "antigravity-accounts") ?? {
        accounts: {},
      };
    if (!accountsFile.accounts || typeof accountsFile.accounts !== "object") {
      accountsFile.accounts = {};
    }

    // Migrate legacy single-account telemetry cache into per-account map if present.
    const legacyCached = readTelemetryJson<AgyLegacyTelemetryCache>(env.sagyDir, "antigravity");
    if (legacyCached?.windows?.length) {
      const legacyKey = legacyCached.activeAlias || "__default__";
      if (!accountsFile.accounts[legacyKey]) {
        accountsFile.accounts[legacyKey] = {
          updatedAt: legacyCached.updatedAt,
          planNote: legacyCached.planNote,
          accountEmail: legacyCached.accountEmail,
          windows: legacyCached.windows,
        };
      }
    }

    const activeKey = agyState.activeAlias ?? "__default__";
    const activeCached = accountsFile.accounts[activeKey];
    const activeCacheAgeMs = activeCached?.updatedAt
      ? env.nowMs - (parseTimestampMs(activeCached.updatedAt) ?? 0)
      : Infinity;
    const cacheFresh = activeCacheAgeMs < 60_000 && !env.forceRefreshQuota;

    let liveParsed: ReturnType<typeof queryAgyUsageLive> = null;
    if (!cacheFresh && cliPath && env.checkLiveQuota !== false) {
      liveParsed = queryAgyUsageLive(cliPath, env.nowMs);
      if (liveParsed && liveParsed.windows.length > 0) {
        const updatedEntry: AgyAccountCacheEntry = {
          updatedAt: new Date(env.nowMs).toISOString(),
          planNote: liveParsed.planNote,
          accountEmail: liveParsed.accountEmail,
          windows: liveParsed.windows.map((w) => ({
            label: w.label,
            usedPercent: w.usedPercent,
            resetsAt: w.resetsAt,
            resetsInText: w.resetsInText,
          })),
        };
        accountsFile.accounts[activeKey] = updatedEntry;
        writeTelemetryJson(env.sagyDir, "antigravity-accounts", accountsFile);
      }
    }

    if (liveParsed && liveParsed.windows.length > 0) {
      windows.push(...liveParsed.windows);
      if (liveParsed.planNote) notes.push(liveParsed.planNote);
      detectedEmail = liveParsed.accountEmail;
      resolvedExactQuota = true;
    } else if (activeCached?.windows?.length && activeCacheAgeMs < 24 * 3600 * 1000) {
      windows.push(...hydrateCachedWindows(activeCached.windows, env.nowMs));
      if (activeCached.planNote) notes.push(activeCached.planNote);
      detectedEmail = activeCached.accountEmail;
      resolvedExactQuota = true;
    }

    // Build per-account quota list for ALL saved Antigravity profiles (active account first).
    if (agyState.profiles.length > 0) {
      const sortedProfiles = [...agyState.profiles].sort((a, b) => {
        if (a.alias === agyState.activeAlias) return -1;
        if (b.alias === agyState.activeAlias) return 1;
        return 0;
      });
      accountQuotas = sortedProfiles.map((p) => {
        const isActive = p.alias === agyState.activeAlias;
        const entry = accountsFile.accounts[p.alias];
        const entryWindows = isActive && windows.length > 0
          ? windows
          : hydrateCachedWindows(entry?.windows, env.nowMs);
        return {
          alias: p.alias,
          email: p.email ?? entry?.accountEmail,
          note: p.note,
          isActive,
          updatedAt: isActive && liveParsed ? new Date(env.nowMs).toISOString() : entry?.updatedAt,
          windows: entryWindows,
          planNote: entry?.planNote,
        };
      });
    }
  }

  if (installed && !resolvedExactQuota) {
    const rule = env.config.agentResets.antigravity ?? { kind: "rolling_hours", hours: 5 };
    const win = computeConfiguredReset(rule, env.nowMs, activityTimestamps);
    if (win) windows.push(win);
    notes.push("未能读取官方 agy usage --json（可能未登录或离线），当前按本地会话推算 5h 窗口");
  }

  const finalAccountLabel = accountLabel ?? detectedEmail;

  return {
    id: "antigravity",
    name: "Antigravity (agy)",
    category: "hybrid",
    installed,
    surfaces: { cliPath, appPath, configDir },
    accountLabel: finalAccountLabel,
    authStatus,
    usage: finalizeUsageBuckets({ last5h, today, last7d }, "antigravity"),
    dailyTrend: dailyAcc.finalize(),
    windows,
    accountQuotas,
    lastActivityAt: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : undefined,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 2. Claude Code (`claude` CLI + Claude.app)
// ---------------------------------------------------------------------------
function collectClaudeCode(env: ScanEnvironment, apps: DiscoveredApp[]): AgentUsageReport {
  const cliPath = findExecutable(["claude"], env.pathDirs);
  const appPath = findMacApp(["Claude.app"], apps);
  const claudeDir = path.join(env.homeDir, ".claude");
  const configDir = fs.existsSync(claudeDir) ? claudeDir : undefined;
  const installed = Boolean(cliPath || appPath);

  const notes: string[] = [];
  const windows: QuotaWindow[] = [];
  const activityTimestamps: number[] = [];
  let lastActivityMs = 0;

  const todayStart = startOfLocalDayMs(env.nowMs);
  const cutoff7d = env.nowMs - SEVEN_DAYS_MS;
  const cutoff5h = env.nowMs - FIVE_HOURS_MS;

  const last5h = emptyTokenStats();
  const today = emptyTokenStats();
  const last7d = emptyTokenStats();
  const dailyAcc = createDailyTrendAccumulator(env.nowMs);
  const sessions5h = new Set<string>();
  const sessionsToday = new Set<string>();
  const sessions7d = new Set<string>();

  const projectsDir = path.join(claudeDir, "projects");
  if (installed && fs.existsSync(projectsDir)) {
    const files = collectRecentFiles(projectsDir, {
      extensions: [".jsonl"],
      cutoffMs: cutoff7d,
      maxDepth: 4,
      maxFiles: 1000,
    });

    for (const file of files) {
      if (file.size > MAX_JSONL_FILE_BYTES) continue;
      let content: string;
      try {
        content = fs.readFileSync(file.filePath, "utf8");
      } catch {
        continue;
      }
      const seenMessageIds = new Set<string>();
      for (const line of content.split("\n")) {
        if (!line.trim()) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const message = obj.message as Record<string, unknown> | undefined;
        const usage = (message?.usage ?? obj.usage) as Record<string, unknown> | undefined;
        if (!usage) continue;

        const msgId = typeof message?.id === "string" ? message.id : undefined;
        if (msgId) {
          if (seenMessageIds.has(msgId)) continue;
          seenMessageIds.add(msgId);
        }

        const ts = parseTimestampMs(obj.timestamp) ?? file.mtimeMs;
        if (ts < cutoff7d) continue;
        activityTimestamps.push(ts);
        if (ts > lastActivityMs) lastActivityMs = ts;

        const delta = {
          input: Number(usage.input_tokens ?? 0) || 0,
          output: Number(usage.output_tokens ?? 0) || 0,
          cacheRead: Number(usage.cache_read_input_tokens ?? 0) || 0,
          cacheWrite: Number(usage.cache_creation_input_tokens ?? 0) || 0,
        };
        if (delta.input + delta.output + delta.cacheRead + delta.cacheWrite <= 0) continue;

        addTokens(last7d, delta);
        dailyAcc.add(ts, delta, "claude-code");
        sessions7d.add(file.filePath);
        if (ts >= todayStart) {
          addTokens(today, delta);
          sessionsToday.add(file.filePath);
        }
        if (ts >= cutoff5h) {
          addTokens(last5h, delta);
          sessions5h.add(file.filePath);
        }
      }
    }
  }

  last5h.sessions = sessions5h.size;
  today.sessions = sessionsToday.size;
  last7d.sessions = sessions7d.size;

  interface ClaudeTelemetry {
    updatedAt?: string;
    rate_limits?: {
      five_hour?: { used_percentage?: number; resets_at?: number };
      seven_day?: { used_percentage?: number; resets_at?: number };
    };
  }
  const telemetry = installed ? readTelemetryJson<ClaudeTelemetry>(env.sagyDir, "claude-code") : null;
  const telemetryAgeMs = telemetry?.updatedAt
    ? env.nowMs - (parseTimestampMs(telemetry.updatedAt) ?? 0)
    : Infinity;

  if (installed && telemetry?.rate_limits && telemetryAgeMs < 24 * 3600 * 1000) {
    if (telemetry.rate_limits.five_hour) {
      windows.push(
        buildQuotaWindow({
          label: "5h",
          usedPercent: telemetry.rate_limits.five_hour.used_percentage,
          resetsAtMs: parseTimestampMs(telemetry.rate_limits.five_hour.resets_at) ?? undefined,
          nowMs: env.nowMs,
          source: "exact",
        }),
      );
    }
    if (telemetry.rate_limits.seven_day) {
      windows.push(
        buildQuotaWindow({
          label: "7d",
          usedPercent: telemetry.rate_limits.seven_day.used_percentage,
          resetsAtMs: parseTimestampMs(telemetry.rate_limits.seven_day.resets_at) ?? undefined,
          nowMs: env.nowMs,
          source: "exact",
        }),
      );
    }
    const claudeState = getAgentProfiles(loadProfiles(env.sagyDir), "claude-code");
    saveAccountTelemetryWindows(
      env.sagyDir,
      "claude-code",
      claudeState.activeAlias ?? "__default__",
      windows,
      env.nowMs,
    );
  } else if (installed) {
    const block = computeRollingBlockReset(activityTimestamps, 5, env.nowMs);
    if (block) {
      windows.push(
        buildQuotaWindow({
          label: "5h",
          resetsAtMs: block.resetsAtMs,
          nowMs: env.nowMs,
          source: "estimated",
          detail: "由本地 JSONL 活跃块推算（配置 statusLine 钩子可获官方精确百分比）",
        }),
      );
    } else if (env.config.agentResets["claude-code"]) {
      const cfgWin = computeConfiguredReset(
        env.config.agentResets["claude-code"],
        env.nowMs,
        activityTimestamps,
      );
      if (cfgWin) windows.push(cfgWin);
    } else {
      windows.push({
        label: "5h",
        source: "estimated",
        resetsInText: "窗口空闲",
      });
    }
  }

  return {
    id: "claude-code",
    name: "Claude Code",
    category: "hybrid",
    installed,
    surfaces: { cliPath, appPath, configDir },
    usage: finalizeUsageBuckets({ last5h, today, last7d }, "claude-code"),
    dailyTrend: dailyAcc.finalize(),
    windows,
    lastActivityAt: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : undefined,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 3. OpenAI Codex (`codex` CLI + Codex.app)
// ---------------------------------------------------------------------------
function collectCodex(env: ScanEnvironment, apps: DiscoveredApp[]): AgentUsageReport {
  const cliPath = findExecutable(["codex"], env.pathDirs);
  const appPath = findMacApp(["Codex.app", "ChatGPT.app"], apps);
  const codexDir = path.join(env.homeDir, ".codex");
  const configDir = fs.existsSync(codexDir) ? codexDir : undefined;
  const installed = Boolean(cliPath || appPath);

  const notes: string[] = [];
  const windows: QuotaWindow[] = [];
  let lastActivityMs = 0;

  const todayStart = startOfLocalDayMs(env.nowMs);
  const cutoff7d = env.nowMs - SEVEN_DAYS_MS;
  const cutoff5h = env.nowMs - FIVE_HOURS_MS;

  const last5h = emptyTokenStats();
  const today = emptyTokenStats();
  const last7d = emptyTokenStats();
  const dailyAcc = createDailyTrendAccumulator(env.nowMs);
  const sessions5h = new Set<string>();
  const sessionsToday = new Set<string>();
  const sessions7d = new Set<string>();

  let latestRateLimitTs = 0;
  let latestPrimary: { used_percent?: number; resets_at?: number; window_minutes?: number } | null =
    null;
  let latestSecondary: {
    used_percent?: number;
    resets_at?: number;
    window_minutes?: number;
  } | null = null;

  const sessionsDir = path.join(codexDir, "sessions");
  if (installed && fs.existsSync(sessionsDir)) {
    const files = collectRecentFiles(sessionsDir, {
      extensions: [".jsonl"],
      cutoffMs: cutoff7d,
      maxDepth: 5,
      maxFiles: 1000,
    });

    for (const file of files) {
      if (file.size > MAX_JSONL_FILE_BYTES) continue;
      let content: string;
      try {
        content = fs.readFileSync(file.filePath, "utf8");
      } catch {
        continue;
      }

      for (const line of content.split("\n")) {
        if (!line.trim()) continue;
        let obj: Record<string, unknown>;
        try {
          obj = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue;
        }
        const ts = parseTimestampMs(obj.timestamp) ?? file.mtimeMs;
        if (ts > lastActivityMs) lastActivityMs = ts;

        const payload = (obj.payload ?? obj) as Record<string, unknown>;
        const eventType = String(payload.type ?? obj.type ?? "");
        if (eventType !== "token_count") continue;

        const info = payload.info as Record<string, unknown> | undefined;
        const lastUsage = (info?.last_token_usage ?? payload.last_token_usage) as
          | Record<string, unknown>
          | undefined;

        if (lastUsage && ts >= cutoff7d) {
          const delta = {
            input: Number(lastUsage.input_tokens ?? 0) || 0,
            output: Number(lastUsage.output_tokens ?? 0) || 0,
            cacheRead: Number(lastUsage.cached_input_tokens ?? 0) || 0,
            cacheWrite: 0,
          };
          if (delta.input + delta.output + delta.cacheRead > 0) {
            addTokens(last7d, delta);
            dailyAcc.add(ts, delta, "codex");
            sessions7d.add(file.filePath);
            if (ts >= todayStart) {
              addTokens(today, delta);
              sessionsToday.add(file.filePath);
            }
            if (ts >= cutoff5h) {
              addTokens(last5h, delta);
              sessions5h.add(file.filePath);
            }
          }
        }

        const rateLimits = (payload.rate_limits ?? info?.rate_limits) as
          | {
              primary?: { used_percent?: number; resets_at?: number; window_minutes?: number };
              secondary?: { used_percent?: number; resets_at?: number; window_minutes?: number };
            }
          | undefined;

        if (rateLimits && ts >= latestRateLimitTs) {
          latestRateLimitTs = ts;
          if (rateLimits.primary) latestPrimary = rateLimits.primary;
          if (rateLimits.secondary) latestSecondary = rateLimits.secondary;
        }
      }
    }
  }

  last5h.sessions = sessions5h.size;
  today.sessions = sessionsToday.size;
  last7d.sessions = sessions7d.size;

  if (installed && latestPrimary) {
    const label =
      latestPrimary.window_minutes && latestPrimary.window_minutes >= 1440 && latestPrimary.window_minutes % 1440 === 0
        ? `${Math.round(latestPrimary.window_minutes / 1440)}d`
        : latestPrimary.window_minutes && latestPrimary.window_minutes >= 60
          ? `${Math.round(latestPrimary.window_minutes / 60)}h`
          : "5h";
    windows.push(
      buildQuotaWindow({
        label,
        usedPercent: latestPrimary.used_percent,
        resetsAtMs: parseTimestampMs(latestPrimary.resets_at) ?? undefined,
        nowMs: env.nowMs,
        source: "exact",
      }),
    );
  }
  if (installed && latestSecondary) {
    const label =
      latestSecondary.window_minutes && latestSecondary.window_minutes >= 1440
        ? `${Math.round(latestSecondary.window_minutes / 1440)}d`
        : "7d";
    windows.push(
      buildQuotaWindow({
        label,
        usedPercent: latestSecondary.used_percent,
        resetsAtMs: parseTimestampMs(latestSecondary.resets_at) ?? undefined,
        nowMs: env.nowMs,
        source: "exact",
      }),
    );
  }

  if (installed && windows.length > 0) {
    const codexState = getAgentProfiles(loadProfiles(env.sagyDir), "codex");
    saveAccountTelemetryWindows(
      env.sagyDir,
      "codex",
      codexState.activeAlias ?? "__default__",
      windows,
      env.nowMs,
    );
  }

  if (windows.length === 0 && installed && env.config.agentResets.codex) {
    const w = computeConfiguredReset(env.config.agentResets.codex, env.nowMs);
    if (w) windows.push(w);
  }

  return {
    id: "codex",
    name: "OpenAI Codex",
    category: "hybrid",
    installed,
    surfaces: { cliPath, appPath, configDir },
    usage: finalizeUsageBuckets({ last5h, today, last7d }, "codex"),
    dailyTrend: dailyAcc.finalize(),
    windows,
    lastActivityAt: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : undefined,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 4. Gemini CLI (`gemini`)
// ---------------------------------------------------------------------------
function collectGeminiCli(env: ScanEnvironment): AgentUsageReport {
  const cliPath = findExecutable(["gemini"], env.pathDirs);
  const tmpDir = path.join(env.homeDir, ".gemini", "tmp");
  const configDir = findExistingDir([tmpDir, path.join(env.homeDir, ".gemini", "settings.json")]);
  const installed = Boolean(cliPath);

  const windows: QuotaWindow[] = [];
  const notes: string[] = [];
  let lastActivityMs = 0;

  const todayStart = startOfLocalDayMs(env.nowMs);
  const cutoff7d = env.nowMs - SEVEN_DAYS_MS;
  const cutoff5h = env.nowMs - FIVE_HOURS_MS;

  const last5h = emptyTokenStats();
  const today = emptyTokenStats();
  const last7d = emptyTokenStats();
  const dailyAcc = createDailyTrendAccumulator(env.nowMs);

  if (installed && fs.existsSync(tmpDir)) {
    const chatFiles = collectRecentFiles(tmpDir, {
      extensions: [".json"],
      cutoffMs: cutoff7d,
      maxDepth: 4,
      maxFiles: 500,
    }).filter((f) => f.filePath.includes(`${path.sep}chats${path.sep}`));

    for (const file of chatFiles) {
      if (file.mtimeMs > lastActivityMs) lastActivityMs = file.mtimeMs;
      try {
        const data = JSON.parse(fs.readFileSync(file.filePath, "utf8")) as {
          messages?: Array<{
            timestamp?: string;
            tokens?: { input?: number; output?: number; cached?: number };
          }>;
        };
        if (!Array.isArray(data.messages)) continue;
        let counted7d = false;
        let countedToday = false;
        let counted5h = false;
        for (const msg of data.messages) {
          if (!msg.tokens) continue;
          const ts = parseTimestampMs(msg.timestamp) ?? file.mtimeMs;
          if (ts < cutoff7d) continue;
          const delta = {
            input: Number(msg.tokens.input ?? 0) || 0,
            output: Number(msg.tokens.output ?? 0) || 0,
            cacheRead: Number(msg.tokens.cached ?? 0) || 0,
            cacheWrite: 0,
          };
          addTokens(last7d, delta);
          dailyAcc.add(ts, delta, "gemini-cli");
          counted7d = true;
          if (ts >= todayStart) {
            addTokens(today, delta);
            countedToday = true;
          }
          if (ts >= cutoff5h) {
            addTokens(last5h, delta);
            counted5h = true;
          }
        }
        if (counted7d) last7d.sessions += 1;
        if (countedToday) today.sessions += 1;
        if (counted5h) last5h.sessions += 1;
      } catch {
        // ignore malformed chat JSON
      }
    }
  }

  if (installed && env.config.agentResets["gemini-cli"]) {
    const w = computeConfiguredReset(env.config.agentResets["gemini-cli"], env.nowMs);
    if (w) windows.push(w);
  }

  return {
    id: "gemini-cli",
    name: "Gemini CLI",
    category: "cli",
    installed,
    surfaces: { cliPath, configDir },
    usage: finalizeUsageBuckets({ last5h, today, last7d }, "gemini-cli"),
    dailyTrend: dailyAcc.finalize(),
    windows,
    lastActivityAt: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : undefined,
    notes,
  };
}

// ---------------------------------------------------------------------------
// 5. OpenCode (`opencode` CLI + OpenCode.app)
// ---------------------------------------------------------------------------
function collectOpenCode(env: ScanEnvironment, apps: DiscoveredApp[]): AgentUsageReport {
  const cliPath = findExecutable(["opencode"], env.pathDirs);
  const appPath = findMacApp(["OpenCode.app"], apps);
  const dataDir = path.join(env.homeDir, ".local", "share", "opencode");
  const configDir = findExistingDir([dataDir, path.join(env.homeDir, ".config", "opencode")]);
  const installed = Boolean(cliPath || appPath);

  const todayStart = startOfLocalDayMs(env.nowMs);
  const cutoff7d = env.nowMs - SEVEN_DAYS_MS;
  const cutoff5h = env.nowMs - FIVE_HOURS_MS;

  const last5h = emptyTokenStats();
  const today = emptyTokenStats();
  const last7d = emptyTokenStats();
  const dailyAcc = createDailyTrendAccumulator(env.nowMs);
  const sessions5h = new Set<string>();
  const sessionsToday = new Set<string>();
  const sessions7d = new Set<string>();
  let lastActivityMs = 0;

  const messageDir = path.join(dataDir, "storage", "message");
  if (installed && fs.existsSync(messageDir)) {
    const files = collectRecentFiles(messageDir, {
      extensions: [".json"],
      cutoffMs: cutoff7d,
      maxDepth: 4,
      maxFiles: 1500,
    });
    for (const file of files) {
      if (file.mtimeMs > lastActivityMs) lastActivityMs = file.mtimeMs;
      try {
        const msg = JSON.parse(fs.readFileSync(file.filePath, "utf8")) as {
          sessionID?: string;
          time?: { created?: number };
          tokens?: {
            input?: number;
            output?: number;
            cache?: { read?: number; write?: number };
          };
        };
        if (!msg.tokens) continue;
        const ts = parseTimestampMs(msg.time?.created) ?? file.mtimeMs;
        if (ts < cutoff7d) continue;
        const delta = {
          input: Number(msg.tokens.input ?? 0) || 0,
          output: Number(msg.tokens.output ?? 0) || 0,
          cacheRead: Number(msg.tokens.cache?.read ?? 0) || 0,
          cacheWrite: Number(msg.tokens.cache?.write ?? 0) || 0,
        };
        if (delta.input + delta.output + delta.cacheRead + delta.cacheWrite <= 0) continue;
        const sid = msg.sessionID ?? path.dirname(file.filePath);
        addTokens(last7d, delta);
        dailyAcc.add(ts, delta, "opencode");
        sessions7d.add(sid);
        if (ts >= todayStart) {
          addTokens(today, delta);
          sessionsToday.add(sid);
        }
        if (ts >= cutoff5h) {
          addTokens(last5h, delta);
          sessions5h.add(sid);
        }
      } catch {
        // ignore
      }
    }
  }

  last5h.sessions = sessions5h.size;
  today.sessions = sessionsToday.size;
  last7d.sessions = sessions7d.size;

  const windows: QuotaWindow[] = [];
  if (installed && env.config.agentResets.opencode) {
    const w = computeConfiguredReset(env.config.agentResets.opencode, env.nowMs);
    if (w) windows.push(w);
  }

  return {
    id: "opencode",
    name: "OpenCode",
    category: "hybrid",
    installed,
    surfaces: { cliPath, appPath, configDir },
    usage: finalizeUsageBuckets({ last5h, today, last7d }, "opencode"),
    dailyTrend: dailyAcc.finalize(),
    windows,
    lastActivityAt: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : undefined,
    notes: [],
  };
}

// ---------------------------------------------------------------------------
// 6. Comprehensive Registry of AI Agent CLIs, Desktop Apps & IDE Extensions
//    NOTE: NEVER mark installed from leftover config dirs alone!
// ---------------------------------------------------------------------------
interface AgentSpec {
  id: string;
  name: string;
  category: AgentUsageReport["category"];
  cliNames?: string[];
  appPatterns?: string[];
  ideExtensionPrefixes?: string[];
  ghExtensionDir?: string;
  configDirs?: (homeDir: string) => string[];
  defaultNote?: string;
}

const AGENT_SPECS: AgentSpec[] = [
  // AI Coding IDEs & Hybrid CLIs
  {
    id: "cursor",
    name: "Cursor",
    category: "ide",
    cliNames: ["cursor", "cursor-agent"],
    appPatterns: ["Cursor.app", "Cursor*"],
    configDirs: (h) => [
      path.join(h, ".cursor"),
      path.join(h, "Library", "Application Support", "Cursor"),
    ],
  },
  {
    id: "windsurf",
    name: "Windsurf",
    category: "ide",
    cliNames: ["windsurf"],
    appPatterns: ["Windsurf.app", "Windsurf*"],
    configDirs: (h) => [path.join(h, ".codeium", "windsurf")],
  },
  {
    id: "trae",
    name: "Trae",
    category: "ide",
    cliNames: ["trae"],
    appPatterns: ["Trae.app", "Trae CN.app", "Trae*"],
    configDirs: (h) => [path.join(h, "Library", "Application Support", "Trae")],
  },
  {
    id: "kiro",
    name: "Kiro",
    category: "ide",
    cliNames: ["kiro", "kiro-cli"],
    appPatterns: ["Kiro.app", "Kiro*"],
    configDirs: (h) => [path.join(h, ".kiro")],
  },
  {
    id: "qoder",
    name: "Qoder",
    category: "ide",
    cliNames: ["qoder", "qodercli"],
    appPatterns: ["Qoder.app", "Qoder*"],
  },
  {
    id: "codebuddy",
    name: "CodeBuddy",
    category: "hybrid",
    cliNames: ["codebuddy"],
    appPatterns: ["CodeBuddy.app", "CodeBuddy*"],
  },
  {
    id: "zed",
    name: "Zed",
    category: "ide",
    cliNames: ["zed"],
    appPatterns: ["Zed.app", "Zed Preview.app"],
    configDirs: (h) => [path.join(h, ".config", "zed")],
  },
  {
    id: "void",
    name: "Void",
    category: "ide",
    appPatterns: ["Void.app"],
  },
  {
    id: "pearai",
    name: "PearAI",
    category: "ide",
    appPatterns: ["PearAI.app"],
  },
  {
    id: "marscode",
    name: "MarsCode",
    category: "ide",
    appPatterns: ["MarsCode.app"],
  },

  // Terminal / Agent CLIs
  {
    id: "github-copilot",
    name: "GitHub Copilot",
    category: "hybrid",
    cliNames: ["copilot", "github-copilot-cli"],
    ghExtensionDir: "gh-copilot",
    ideExtensionPrefixes: ["github.copilot-"],
  },
  {
    id: "qwen-code",
    name: "Qwen Code",
    category: "cli",
    cliNames: ["qwen"],
    configDirs: (h) => [path.join(h, ".qwen")],
  },
  {
    id: "kimi-cli",
    name: "Kimi CLI",
    category: "cli",
    cliNames: ["kimi"],
    configDirs: (h) => [path.join(h, ".kimi")],
  },
  {
    id: "aider",
    name: "Aider",
    category: "cli",
    cliNames: ["aider"],
  },
  {
    id: "amp",
    name: "Amp",
    category: "cli",
    cliNames: ["amp"],
  },
  {
    id: "goose",
    name: "Goose",
    category: "hybrid",
    cliNames: ["goose"],
    appPatterns: ["Goose.app"],
  },
  {
    id: "amazon-q",
    name: "Amazon Q",
    category: "hybrid",
    cliNames: ["q"],
    appPatterns: ["Amazon Q.app"],
  },
  {
    id: "droid",
    name: "Factory Droid",
    category: "cli",
    cliNames: ["droid"],
  },
  {
    id: "auggie",
    name: "Augment",
    category: "hybrid",
    cliNames: ["auggie"],
    ideExtensionPrefixes: ["augment.vscode-augment-"],
  },
  {
    id: "cody",
    name: "Sourcegraph Cody",
    category: "hybrid",
    cliNames: ["cody"],
    ideExtensionPrefixes: ["sourcegraph.cody-ai-"],
  },
  {
    id: "crush",
    name: "Crush",
    category: "cli",
    cliNames: ["crush"],
  },
  {
    id: "iflow",
    name: "iFlow CLI",
    category: "cli",
    cliNames: ["iflow"],
  },
  {
    id: "openclaw",
    name: "OpenClaw",
    category: "hybrid",
    cliNames: ["openclaw", "clawdbot"],
    appPatterns: ["OpenClaw.app"],
  },
  {
    id: "grok",
    name: "Grok",
    category: "hybrid",
    cliNames: ["grok"],
    appPatterns: ["Grok Build.app", "Grok Bot.app", "Grok.app"],
    configDirs: (h) => [path.join(h, ".grok")],
  },
  {
    id: "command-code",
    name: "Command Code",
    category: "cli",
    cliNames: ["cmd", "command-code", "cmdc", "commandcode"],
    configDirs: (h) => [path.join(h, ".commandcode")],
  },

  // AI Desktop Apps & Local Agent Runtimes
  {
    id: "cherry-studio",
    name: "Cherry Studio",
    category: "desktop",
    appPatterns: ["Cherry Studio.app"],
  },
  {
    id: "chatbox",
    name: "Chatbox",
    category: "desktop",
    appPatterns: ["Chatbox.app"],
  },
  {
    id: "ollama",
    name: "Ollama",
    category: "hybrid",
    cliNames: ["ollama"],
    appPatterns: ["Ollama.app"],
  },
  {
    id: "lm-studio",
    name: "LM Studio",
    category: "hybrid",
    cliNames: ["lms"],
    appPatterns: ["LM Studio.app"],
  },
  {
    id: "jan",
    name: "Jan",
    category: "desktop",
    appPatterns: ["Jan.app"],
  },
  {
    id: "warp",
    name: "Warp",
    category: "desktop",
    appPatterns: ["Warp.app"],
  },
  {
    id: "perplexity",
    name: "Perplexity",
    category: "desktop",
    appPatterns: ["Perplexity.app"],
  },

  // IDE Agent Extensions (only detected when extension folder actually exists)
  {
    id: "cline",
    name: "Cline",
    category: "ide",
    cliNames: ["cline"],
    ideExtensionPrefixes: ["saoudrizwan.claude-dev-"],
  },
  {
    id: "roo-code",
    name: "Roo Code",
    category: "ide",
    cliNames: ["roo"],
    ideExtensionPrefixes: ["rooveterinaryinc.roo-cline-"],
  },
  {
    id: "kilo-code",
    name: "Kilo Code",
    category: "ide",
    ideExtensionPrefixes: ["kilocode.kilo-code-"],
  },
  {
    id: "continue",
    name: "Continue",
    category: "ide",
    cliNames: ["cn"],
    ideExtensionPrefixes: ["continue.continue-"],
  },
  {
    id: "lingma",
    name: "通义灵码 (Lingma)",
    category: "ide",
    ideExtensionPrefixes: ["alibaba-cloud.tongyi-lingma-"],
  },
];

function collectSpecAgent(
  spec: AgentSpec,
  env: ScanEnvironment,
  apps: DiscoveredApp[],
): AgentUsageReport {
  const cliPath = spec.cliNames ? findExecutable(spec.cliNames, env.pathDirs) : undefined;
  const appPath = spec.appPatterns ? findMacApp(spec.appPatterns, apps) : undefined;

  let extensionPath = spec.ideExtensionPrefixes
    ? findIdeExtension(env.homeDir, spec.ideExtensionPrefixes)
    : undefined;

  if (!extensionPath && spec.ghExtensionDir) {
    const ghExt = path.join(env.homeDir, ".local", "share", "gh", "extensions", spec.ghExtensionDir);
    if (fs.existsSync(ghExt)) {
      extensionPath = ghExt;
    }
  }

  const configDir = spec.configDirs ? findExistingDir(spec.configDirs(env.homeDir)) : undefined;

  // CRITICAL: Only mark installed if an actual CLI executable, Desktop .app, or IDE extension exists!
  const installed = Boolean(cliPath || appPath || extensionPath);

  const windows: QuotaWindow[] = [];
  const notes: string[] = [];

  if (installed) {
    const rule = env.config.agentResets[spec.id];
    if (rule) {
      const win = computeConfiguredReset(rule, env.nowMs);
      if (win) windows.push(win);
    } else if (spec.defaultNote) {
      notes.push(spec.defaultNote);
    }
  }

  return {
    id: spec.id,
    name: spec.name,
    category: spec.category,
    installed,
    surfaces: { cliPath, appPath, extensionPath, configDir },
    usage: {},
    windows,
    notes,
  };
}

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
    alerts: alertEval.alerts,
    agents,
  };
}
