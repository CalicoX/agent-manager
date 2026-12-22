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
  extractEmailFromJsonFile,
  finalizeUsageBuckets,
  findExistingDir,
  findExecutable,
  parseTimestampMs,
  type ScanEnvironment,
} from "./common.ts";

// 4. Gemini CLI (`gemini`)
// ---------------------------------------------------------------------------
export function collectGeminiCli(env: ScanEnvironment): AgentUsageReport {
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
      cutoffMs: env.nowMs - THIRTY_DAYS_MS,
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
          if (ts < env.nowMs - THIRTY_DAYS_MS) continue;
          const delta = {
            input: Number(msg.tokens.input ?? 0) || 0,
            output: Number(msg.tokens.output ?? 0) || 0,
            cacheRead: Number(msg.tokens.cached ?? 0) || 0,
            cacheWrite: 0,
          };
          dailyAcc.add(ts, delta, "gemini-cli");
          if (ts >= cutoff7d) {
            addTokens(last7d, delta);
            counted7d = true;
          }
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

  let accountLabel: string | undefined;
  let authStatus: AgentUsageReport["authStatus"] = undefined;
  if (installed) {
    const geminiDir = path.join(env.homeDir, ".gemini");
    accountLabel =
      extractEmailFromJsonFile(path.join(geminiDir, "google_accounts.json")) ??
      extractEmailFromJsonFile(path.join(geminiDir, "oauth_creds.json"));
    if (accountLabel) {
      authStatus = "authenticated";
    }
  }

  return {
    id: "gemini-cli",
    name: "Gemini CLI",
    category: "cli",
    installed,
    surfaces: { cliPath, configDir },
    accountLabel,
    authStatus,
    usage: finalizeUsageBuckets({ last5h, today, last7d }, "gemini-cli"),
    dailyTrend: dailyAcc.finalize(),
    dailyTrend30: dailyAcc.finalize30(),
    windows,
    lastActivityAt: lastActivityMs > 0 ? new Date(lastActivityMs).toISOString() : undefined,
    notes,
  };
}

// ---------------------------------------------------------------------------
