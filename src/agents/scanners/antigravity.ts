import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { getAgentProfiles, loadProfiles } from "../../config.ts";
import type { AgentAccountQuota, AgentUsageReport, QuotaWindow } from "../../types.ts";
import { buildQuotaWindow, computeConfiguredReset, computeRollingBlockReset, emptyTokenStats, startOfLocalDayMs } from "../reset-calc.ts";
import {
  FIVE_HOURS_MS,
  MAX_JSONL_FILE_BYTES,
  SEVEN_DAYS_MS,
  THIRTY_DAYS_MS,
  addTokens,
  collectRecentFiles,
  createDailyTrendAccumulator,
  finalizeUsageBuckets,
  findExistingDir,
  findExecutable,
  findMacApp,
  hydrateCachedWindowsGeneric,
  parseTimestampMs,
  readAccountsTelemetry,
  readTelemetryJson,
  saveAccountTelemetryWindows,
  writeTelemetryJson,
  type DiscoveredApp,
  type ScanEnvironment,
} from "./common.ts";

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
    const description =
      typeof bucket.description === "string" && bucket.description.trim()
        ? bucket.description.trim()
        : undefined;

    if (bucket.disabled === true || String(bucket.status ?? "").toLowerCase() === "disabled") {
      windows.push({
        label,
        disabled: true,
        resetsInText: description?.toLowerCase().includes("weekly") ? "周额度已用尽" : "已禁用",
        detail: description,
        source: "exact",
      });
      return;
    }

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

// 1. Antigravity (agy CLI + Antigravity App / IDE)
// ---------------------------------------------------------------------------
export function collectAntigravity(env: ScanEnvironment, apps: DiscoveredApp[]): AgentUsageReport {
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
      cutoffMs: env.nowMs - THIRTY_DAYS_MS,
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
        if (ts < env.nowMs - THIRTY_DAYS_MS) continue;
        if (ts >= cutoff7d) activityTimestamps.push(ts);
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
          dailyAcc.add(ts, delta, "antigravity");
          if (ts >= cutoff7d) {
            addTokens(last7d, delta);
            sessions7d.add(sessionId);
          }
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
    disabled?: boolean;
    detail?: string;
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
      if (w.disabled) {
        return {
          label: w.label,
          disabled: true,
          resetsInText: w.resetsInText ?? "周额度已用尽",
          detail: w.detail,
          source: "exact" as const,
        };
      }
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
            disabled: w.disabled,
            detail: w.detail,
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
    dailyTrend30: dailyAcc.finalize30(),
    windows,
    accountQuotas,
    lastActivityAt: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : undefined,
    notes,
  };
}

// ---------------------------------------------------------------------------
