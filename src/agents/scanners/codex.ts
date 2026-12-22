import fs from "node:fs";
import path from "node:path";
import { getAgentProfiles, loadProfiles } from "../../config.ts";
import type { AgentUsageReport, QuotaWindow } from "../../types.ts";
import { buildQuotaWindow, computeRollingBlockReset, emptyTokenStats, startOfLocalDayMs } from "../reset-calc.ts";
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
  parseTimestampMs,
  saveAccountTelemetryWindows,
  type DiscoveredApp,
  type ScanEnvironment,
} from "./common.ts";

// 3. OpenAI Codex (`codex` CLI + Codex.app)
// ---------------------------------------------------------------------------
export function collectCodex(env: ScanEnvironment, apps: DiscoveredApp[]): AgentUsageReport {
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
      cutoffMs: env.nowMs - THIRTY_DAYS_MS,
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

        if (lastUsage && ts >= env.nowMs - THIRTY_DAYS_MS) {
          const delta = {
            input: Number(lastUsage.input_tokens ?? 0) || 0,
            output: Number(lastUsage.output_tokens ?? 0) || 0,
            cacheRead: Number(lastUsage.cached_input_tokens ?? 0) || 0,
            cacheWrite: 0,
          };
          if (delta.input + delta.output + delta.cacheRead > 0) {
            dailyAcc.add(ts, delta, "codex");
            if (ts >= cutoff7d) {
              addTokens(last7d, delta);
              sessions7d.add(file.filePath);
            }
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
    dailyTrend30: dailyAcc.finalize30(),
    windows,
    lastActivityAt: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : undefined,
    notes,
  };
}

// ---------------------------------------------------------------------------
