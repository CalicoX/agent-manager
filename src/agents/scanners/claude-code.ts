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
  readTelemetryJson,
  saveAccountTelemetryWindows,
  type DiscoveredApp,
  type ScanEnvironment,
} from "./common.ts";

// 2. Claude Code (`claude` CLI + Claude.app)
// ---------------------------------------------------------------------------
export function collectClaudeCode(env: ScanEnvironment, apps: DiscoveredApp[]): AgentUsageReport {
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
      cutoffMs: env.nowMs - THIRTY_DAYS_MS,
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
        if (ts < env.nowMs - THIRTY_DAYS_MS) continue;
        if (ts >= cutoff7d) activityTimestamps.push(ts);
        if (ts > lastActivityMs) lastActivityMs = ts;

        const delta = {
          input: Number(usage.input_tokens ?? 0) || 0,
          output: Number(usage.output_tokens ?? 0) || 0,
          cacheRead: Number(usage.cache_read_input_tokens ?? 0) || 0,
          cacheWrite: Number(usage.cache_creation_input_tokens ?? 0) || 0,
        };
        if (delta.input + delta.output + delta.cacheRead + delta.cacheWrite <= 0) continue;

        dailyAcc.add(ts, delta, "claude-code");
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
    dailyTrend30: dailyAcc.finalize30(),
    windows,
    lastActivityAt: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : undefined,
    notes,
  };
}

// ---------------------------------------------------------------------------
