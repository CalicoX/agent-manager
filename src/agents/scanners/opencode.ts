import fs from "node:fs";
import path from "node:path";
import type { AgentUsageReport, QuotaWindow } from "../../types.ts";
import { computeConfiguredReset, emptyTokenStats, startOfLocalDayMs } from "../reset-calc.ts";
import {
  FIVE_HOURS_MS,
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
  type DiscoveredApp,
  type ScanEnvironment,
} from "./common.ts";

// 5. OpenCode (`opencode` CLI + OpenCode.app)
// ---------------------------------------------------------------------------
export function collectOpenCode(env: ScanEnvironment, apps: DiscoveredApp[]): AgentUsageReport {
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
      cutoffMs: env.nowMs - THIRTY_DAYS_MS,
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
        if (ts < env.nowMs - THIRTY_DAYS_MS) continue;
        const delta = {
          input: Number(msg.tokens.input ?? 0) || 0,
          output: Number(msg.tokens.output ?? 0) || 0,
          cacheRead: Number(msg.tokens.cache?.read ?? 0) || 0,
          cacheWrite: Number(msg.tokens.cache?.write ?? 0) || 0,
        };
        if (delta.input + delta.output + delta.cacheRead + delta.cacheWrite <= 0) continue;
        const sid = msg.sessionID ?? path.dirname(file.filePath);
        dailyAcc.add(ts, delta, "opencode");
        if (ts >= cutoff7d) {
          addTokens(last7d, delta);
          sessions7d.add(sid);
        }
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
    dailyTrend30: dailyAcc.finalize30(),
    windows,
    lastActivityAt: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : undefined,
    notes: [],
  };
}

// ---------------------------------------------------------------------------
// 6. Comprehensive Registry of AI Agent CLIs, Desktop Apps & IDE Extensions
//    NOTE: NEVER mark installed from leftover config dirs alone!
// ---------------------------------------------------------------------------
