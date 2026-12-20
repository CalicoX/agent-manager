import type { AgentResetRule, QuotaWindow, ResetSource, TokenUsageStats } from "../types.ts";

export function emptyTokenStats(): TokenUsageStats {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 0,
    turns: 0,
    sessions: 0,
  };
}

export function formatCountdown(seconds: number): string {
  if (!Number.isFinite(seconds)) return "未知";
  if (seconds <= 0) return "已重置";
  const totalMinutes = Math.ceil(seconds / 60);
  const days = Math.floor(totalMinutes / (60 * 24));
  const hours = Math.floor((totalMinutes % (60 * 24)) / 60);
  const mins = totalMinutes % 60;

  if (days > 0) {
    return hours > 0 ? `${days}d ${hours}h` : `${days}d`;
  }
  if (hours > 0) {
    return mins > 0 ? `${hours}h ${mins}m` : `${hours}h`;
  }
  return `${mins}m`;
}

export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(Math.round(n));
}

export function buildQuotaWindow(params: {
  label: string;
  usedPercent?: number;
  resetsAtMs?: number;
  nowMs: number;
  source: ResetSource;
  detail?: string;
}): QuotaWindow {
  const win: QuotaWindow = {
    label: params.label,
    source: params.source,
  };
  if (typeof params.usedPercent === "number" && Number.isFinite(params.usedPercent)) {
    const clamped = Math.max(0, Math.min(100, Math.round(params.usedPercent * 10) / 10));
    win.usedPercent = clamped;
    win.remainingPercent = Math.round((100 - clamped) * 10) / 10;
  }
  if (typeof params.resetsAtMs === "number" && Number.isFinite(params.resetsAtMs)) {
    win.resetsAt = new Date(params.resetsAtMs).toISOString();
    const diffSec = Math.max(0, Math.floor((params.resetsAtMs - params.nowMs) / 1000));
    win.resetsInSeconds = diffSec;
    win.resetsInText = formatCountdown(diffSec);
  }
  if (params.detail) {
    win.detail = params.detail;
  }
  return win;
}

/**
 * Computes the active rolling block (e.g., 5-hour quota window) from activity timestamps.
 * A new block starts at the first event occurring at or after the previous block's end.
 */
export function computeRollingBlockReset(
  timestampsMs: number[],
  windowHours: number,
  nowMs: number,
): { blockStartMs: number; resetsAtMs: number } | null {
  if (timestampsMs.length === 0 || windowHours <= 0) return null;
  const windowMs = windowHours * 3600 * 1000;
  const sorted = [...timestampsMs].filter((t) => Number.isFinite(t) && t <= nowMs + 60_000).sort((a, b) => a - b);
  if (sorted.length === 0) return null;

  let blockStart = sorted[0];
  let blockEnd = blockStart + windowMs;

  for (let i = 1; i < sorted.length; i++) {
    const ts = sorted[i];
    if (ts >= blockEnd) {
      blockStart = ts;
      blockEnd = ts + windowMs;
    }
  }

  if (nowMs >= blockEnd) {
    return null;
  }
  return { blockStartMs: blockStart, resetsAtMs: blockEnd };
}

export function computeConfiguredReset(
  rule: AgentResetRule,
  nowMs: number,
  activityTimestampsMs: number[] = [],
): QuotaWindow | null {
  const now = new Date(nowMs);

  if (rule.kind === "rolling_hours") {
    const hours = rule.hours ?? 5;
    const block = computeRollingBlockReset(activityTimestampsMs, hours, nowMs);
    if (!block) {
      return {
        label: `${hours}h`,
        source: "estimated",
        resetsInText: "窗口空闲（下次使用后开始计时）",
        detail: rule.label,
      };
    }
    return buildQuotaWindow({
      label: `${hours}h`,
      resetsAtMs: block.resetsAtMs,
      nowMs,
      source: "estimated",
      detail: rule.label,
    });
  }

  if (rule.kind === "daily_utc") {
    const hour = rule.hour ?? 0;
    const minute = rule.minute ?? 0;
    let candidate = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      now.getUTCDate(),
      hour,
      minute,
      0,
      0,
    );
    if (candidate <= nowMs) {
      candidate += 24 * 3600 * 1000;
    }
    return buildQuotaWindow({
      label: "daily",
      resetsAtMs: candidate,
      nowMs,
      source: "configured",
      detail: rule.label,
    });
  }

  if (rule.kind === "weekly") {
    const targetDay = rule.weekday ?? 1; // Monday default
    const hour = rule.hour ?? 0;
    const minute = rule.minute ?? 0;
    const d = new Date(nowMs);
    const currentDay = d.getDay();
    let deltaDays = (targetDay - currentDay + 7) % 7;
    const candidate = new Date(
      d.getFullYear(),
      d.getMonth(),
      d.getDate() + deltaDays,
      hour,
      minute,
      0,
      0,
    );
    if (candidate.getTime() <= nowMs) {
      candidate.setDate(candidate.getDate() + 7);
    }
    return buildQuotaWindow({
      label: "weekly",
      resetsAtMs: candidate.getTime(),
      nowMs,
      source: "configured",
      detail: rule.label,
    });
  }

  if (rule.kind === "monthly") {
    const dayOfMonth = Math.max(1, Math.min(28, rule.dayOfMonth ?? 1));
    const hour = rule.hour ?? 0;
    const minute = rule.minute ?? 0;
    let candidate = Date.UTC(
      now.getUTCFullYear(),
      now.getUTCMonth(),
      dayOfMonth,
      hour,
      minute,
      0,
      0,
    );
    if (candidate <= nowMs) {
      candidate = Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth() + 1,
        dayOfMonth,
        hour,
        minute,
        0,
        0,
      );
    }
    return buildQuotaWindow({
      label: "monthly",
      resetsAtMs: candidate,
      nowMs,
      source: "configured",
      detail: rule.label,
    });
  }

  return null;
}

export function startOfLocalDayMs(nowMs: number): number {
  const d = new Date(nowMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 0, 0, 0, 0).getTime();
}
