import fs from "node:fs";
import path from "node:path";
import { ensureDirSecure, getTelemetryDir, writeJsonAtomic } from "../config.ts";
import type { AgentUsageReport, QuotaAlert, QuotaWindow, SagyConfig } from "../types.ts";

interface AlertWindowState {
  status: "ok" | "low";
  resetsAt?: string;
  lastRemaining?: number;
  updatedAt: string;
}

interface AlertsStateFile {
  version: number;
  windows: Record<string, AlertWindowState>;
}

function getAlertsStatePath(sagyDir: string): string {
  return path.join(getTelemetryDir(sagyDir), "alerts-state.json");
}

function loadAlertsState(sagyDir: string): AlertsStateFile {
  const filePath = getAlertsStatePath(sagyDir);
  if (!fs.existsSync(filePath)) return { version: 1, windows: {} };
  try {
    const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as Partial<AlertsStateFile>;
    if (raw.windows && typeof raw.windows === "object") {
      return { version: 1, windows: raw.windows };
    }
  } catch {
    // ignore corrupt state
  }
  return { version: 1, windows: {} };
}

function saveAlertsState(sagyDir: string, state: AlertsStateFile): void {
  ensureDirSecure(getTelemetryDir(sagyDir));
  writeJsonAtomic(getAlertsStatePath(sagyDir), state);
}

function getRemainingPercent(win: QuotaWindow): number | undefined {
  if (win.disabled) return undefined;
  if (typeof win.remainingPercent === "number" && Number.isFinite(win.remainingPercent)) {
    return Math.max(0, Math.min(100, win.remainingPercent));
  }
  if (typeof win.usedPercent === "number" && Number.isFinite(win.usedPercent)) {
    return Math.max(0, Math.min(100, 100 - win.usedPercent));
  }
  return undefined;
}

function findSuggestedAlias(
  agent: AgentUsageReport,
  currentAlias: string | undefined,
  label: string,
  threshold: number,
): string | undefined {
  const profiles = agent.profiles ?? agent.accountQuotas ?? [];
  let bestAlias: string | undefined;
  let bestRemaining = threshold + 15;

  for (const profile of profiles) {
    if (profile.alias === currentAlias || profile.isActive) continue;
    const match = profile.windows.find((w) => w.label === label);
    const rem = match ? getRemainingPercent(match) : undefined;
    if (typeof rem === "number" && rem > bestRemaining) {
      bestRemaining = rem;
      bestAlias = profile.alias;
    }
  }
  return bestAlias;
}

export function findBestSwitchTarget(
  agent: AgentUsageReport,
): { alias: string; remainingPercent: number; windowLabel?: string } | null {
  const profiles = agent.profiles ?? agent.accountQuotas ?? [];
  let best: { alias: string; remainingPercent: number; windowLabel?: string } | null = null;

  for (const profile of profiles) {
    if (profile.isActive) continue;
    const exactWindows = profile.windows.filter((w) => w.source === "exact");
    if (exactWindows.length === 0) continue;
    let minRem = Infinity;
    let bottleneckLabel: string | undefined;
    for (const win of exactWindows) {
      const rem = getRemainingPercent(win);
      if (typeof rem === "number" && rem < minRem) {
        minRem = rem;
        bottleneckLabel = win.label;
      }
    }
    if (Number.isFinite(minRem) && (!best || minRem > best.remainingPercent)) {
      best = { alias: profile.alias, remainingPercent: minRem, windowLabel: bottleneckLabel };
    }
  }
  return best;
}

export interface EvaluateAlertsResult {
  hasLowQuota: boolean;
  snoozedUntil: string | null;
  alerts: QuotaAlert[];
  newAlerts: QuotaAlert[];
}

export function getActiveSnoozeUntil(config: SagyConfig, nowMs = Date.now()): string | null {
  const raw = config.alertSnoozeUntil;
  if (!raw) return null;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed) || parsed <= nowMs) return null;
  return new Date(parsed).toISOString();
}

export function evaluateQuotaAlerts(
  agents: AgentUsageReport[],
  config: SagyConfig,
  sagyDir: string,
  options?: { persist?: boolean; nowMs?: number },
): EvaluateAlertsResult {
  const threshold = Math.max(5, Math.min(80, config.lowQuotaAlertPercent ?? 15));
  const persist = options?.persist ?? false;
  const nowMs = options?.nowMs ?? Date.now();
  const nowIso = new Date(nowMs).toISOString();
  const snoozedUntil = getActiveSnoozeUntil(config, nowMs);

  const state = loadAlertsState(sagyDir);
  const alerts: QuotaAlert[] = [];
  const newAlerts: QuotaAlert[] = [];
  let hasLowQuota = false;

  for (const agent of agents) {
    if (!agent.installed) continue;

    const profiles = agent.profiles ?? agent.accountQuotas ?? [];
    const checkTargets: Array<{ alias?: string; isActive: boolean; windows: QuotaWindow[] }> = [];

    if (profiles.some((p) => p.windows.length > 0)) {
      for (const p of profiles) {
        if (p.windows.length > 0) {
          checkTargets.push({ alias: p.alias, isActive: p.isActive, windows: p.windows });
        }
      }
    } else if (agent.windows.length > 0) {
      checkTargets.push({ isActive: true, windows: agent.windows });
    }

    for (const target of checkTargets) {
      for (const win of target.windows) {
        if (win.source !== "exact") continue;
        const rem = getRemainingPercent(win);
        if (typeof rem !== "number") continue;

        const key = `${agent.id}::${target.alias ?? "_"}::${win.label}`;
        const prev = state.windows[key];
        const isLow = rem <= threshold;
        const suggestedAlias = isLow
          ? findSuggestedAlias(agent, target.alias, win.label, threshold)
          : undefined;

        if (isLow) {
          if (target.isActive) hasLowQuota = true;
          const acctText = target.alias ? ` (${target.alias})` : "";
          const switchHint = suggestedAlias ? `，建议切到 ${suggestedAlias}` : "";
          const alert: QuotaAlert = {
            kind: "low",
            agentId: agent.id,
            agentName: agent.name,
            alias: target.alias,
            label: win.label,
            remainingPercent: rem,
            suggestedAlias,
            title: `Agent Manager · ${agent.name} 额度告急`,
            message: `${win.label}${acctText} 仅剩 ${Math.round(rem)}%${switchHint}`,
          };
          // Include active low-quota alerts in current dashboard banner.
          if (target.isActive) {
            alerts.push(alert);
          }

          const resetChanged =
            prev?.resetsAt && win.resetsAt && prev.resetsAt !== win.resetsAt;
          if (!prev || prev.status !== "low" || resetChanged) {
            newAlerts.push(alert);
          }
          state.windows[key] = {
            status: "low",
            resetsAt: win.resetsAt,
            lastRemaining: rem,
            updatedAt: nowIso,
          };
        } else {
          const recovered =
            prev?.status === "low" &&
            (rem >= threshold + 15 || win.resetsInText === "已重置");
          if (recovered) {
            const acctText = target.alias ? ` (${target.alias})` : "";
            const alert: QuotaAlert = {
              kind: "recovered",
              agentId: agent.id,
              agentName: agent.name,
              alias: target.alias,
              label: win.label,
              remainingPercent: rem,
              title: `Agent Manager · ${agent.name} 额度已恢复`,
              message: `${win.label}${acctText} 已恢复至 ${Math.round(rem)}%`,
            };
            newAlerts.push(alert);
          }
          state.windows[key] = {
            status: "ok",
            resetsAt: win.resetsAt,
            lastRemaining: rem,
            updatedAt: nowIso,
          };
        }
      }
    }
  }

  if (persist) {
    saveAlertsState(sagyDir, state);
  }

  return {
    hasLowQuota,
    snoozedUntil,
    alerts,
    newAlerts: snoozedUntil ? [] : newAlerts,
  };
}
