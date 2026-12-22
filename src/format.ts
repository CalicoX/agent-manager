import { formatCostUsd, formatTokens } from "./agents/reset-calc.ts";
import type { AgentUsageReport, QuotaWindow, UsageDashboard } from "./types.ts";

const useColor = Boolean(process.stdout.isTTY) && !process.env.NO_COLOR;

const c = {
  bold: (s: string) => (useColor ? `\x1b[1m${s}\x1b[0m` : s),
  dim: (s: string) => (useColor ? `\x1b[2m${s}\x1b[0m` : s),
  green: (s: string) => (useColor ? `\x1b[32m${s}\x1b[0m` : s),
  yellow: (s: string) => (useColor ? `\x1b[33m${s}\x1b[0m` : s),
  red: (s: string) => (useColor ? `\x1b[31m${s}\x1b[0m` : s),
  cyan: (s: string) => (useColor ? `\x1b[36m${s}\x1b[0m` : s),
};

export function renderRemainingBar(remainingPercent: number, width = 12): string {
  const clamped = Math.max(0, Math.min(100, remainingPercent));
  const filled = Math.round((clamped / 100) * width);
  const bar = `${"█".repeat(filled)}${"░".repeat(width - filled)}`;
  if (clamped <= 15) return c.red(bar);
  if (clamped <= 40) return c.yellow(bar);
  return c.green(bar);
}

function formatSourceTag(source: QuotaWindow["source"]): string {
  switch (source) {
    case "exact":
      return c.green("实测");
    case "estimated":
      return c.yellow("推算");
    case "configured":
      return c.cyan("周期");
    default:
      return c.dim("未知");
  }
}

function formatWindowLine(w: QuotaWindow): string {
  const parts: string[] = [`${c.bold(w.label)}:`];
  if (w.disabled) {
    parts.push(c.dim(`不可用（${w.resetsInText ?? "已禁用"}）`));
    parts.push(`[${formatSourceTag(w.source)}]`);
    return parts.join(" ");
  }
  const remaining =
    typeof w.remainingPercent === "number"
      ? w.remainingPercent
      : typeof w.usedPercent === "number"
        ? Math.max(0, Math.min(100, 100 - w.usedPercent))
        : undefined;
  if (typeof remaining === "number") {
    parts.push(`${renderRemainingBar(remaining)} 剩余 ${remaining.toFixed(0)}%`);
  }
  if (w.resetsInText) {
    parts.push(`重置 ${c.cyan(w.resetsInText)}`);
  }
  if (w.resetsAt) {
    const dt = new Date(w.resetsAt);
    const localTime = `${String(dt.getMonth() + 1).padStart(2, "0")}-${String(dt.getDate()).padStart(2, "0")} ${String(dt.getHours()).padStart(2, "0")}:${String(dt.getMinutes()).padStart(2, "0")}`;
    parts.push(c.dim(`(${localTime})`));
  }
  parts.push(`[${formatSourceTag(w.source)}]`);
  return parts.join(" ");
}

function formatSurfaceBadges(agent: AgentUsageReport): string {
  const tags: string[] = [];
  if (agent.surfaces.cliPath) tags.push("CLI");
  if (agent.surfaces.appPath) tags.push("Desktop");
  if (agent.surfaces.extensionPath) tags.push("IDE插件");
  return tags.length > 0 ? c.dim(`[${tags.join(" + ")}]`) : "";
}

export function renderUsageDashboard(dashboard: UsageDashboard, showAll = false): string {
  const lines: string[] = [];
  lines.push(c.bold("Agent Manager · 本机 AI Agent 用量与重置总览"));
  lines.push(
    c.dim(
      `已检测到 ${dashboard.installedCount}/${dashboard.totalScanned} 款 Agent 软件 · 更新时间 ${new Date(dashboard.generatedAt).toLocaleString()}`,
    ),
  );

  if (dashboard.agyProfiles.length > 0) {
    const listText = dashboard.agyProfiles
      .map((p) =>
        p.alias === dashboard.activeAgyAlias
          ? c.green(`● ${p.alias}${p.email ? ` (${p.email})` : ""}`)
          : c.dim(`○ ${p.alias}${p.email ? ` (${p.email})` : ""}`),
      )
      .join("   ");
    lines.push(`AGY 账号: ${listText}`);
  }
  lines.push("");

  const targets = showAll ? dashboard.agents : dashboard.agents.filter((a) => a.installed);
  if (targets.length === 0) {
    lines.push(c.dim("未在本机检测到已知的 Agent 软件。可加上 --all 查看完整支持列表。"));
    return lines.join("\n");
  }

  for (const agent of targets) {
    const statusDot = agent.installed ? c.green("●") : c.dim("○");
    const headerParts = [statusDot, c.bold(agent.name), formatSurfaceBadges(agent)];
    if (agent.accountLabel) {
      headerParts.push(c.cyan(`账号: ${agent.accountLabel}`));
    }
    if (agent.authStatus === "unauthenticated") {
      headerParts.push(c.red("未登录"));
    }
    lines.push(headerParts.filter(Boolean).join(" "));

    if (!agent.installed) {
      lines.push(c.dim("  未安装"));
      continue;
    }

    // Usage metrics
    const usageChunks: string[] = [];
    const formatBucket = (label: string, u: NonNullable<AgentUsageReport["usage"]["today"]>, tail: string) => {
      if (u.totalTokens > 0) {
        const cost = u.estimatedCostUsd ? ` ${c.dim(`≈${formatCostUsd(u.estimatedCostUsd)}`)}` : "";
        return `${label}: ${c.bold(formatTokens(u.totalTokens))} tok (${tail})${cost}`;
      }
      return `${label}: ${u.turns} 轮 / ${u.sessions} 会话`;
    };
    if (agent.usage.last5h) {
      usageChunks.push(formatBucket("近5h", agent.usage.last5h, `${agent.usage.last5h.turns} 轮`));
    }
    if (agent.usage.today) {
      usageChunks.push(formatBucket("今日", agent.usage.today, `${agent.usage.today.turns} 轮`));
    }
    if (agent.usage.last7d) {
      usageChunks.push(formatBucket("近7d", agent.usage.last7d, `${agent.usage.last7d.sessions} 会话`));
    }
    if (usageChunks.length > 0) {
      lines.push(`  用量  ${usageChunks.join("  |  ")}`);
    } else {
      lines.push(c.dim("  用量  近 7 天无本地日志记录（或该客户端未落盘本地用量）"));
    }

    // Per-agent account profile summary (when no per-account quota breakdown exists)
    const hasAccountQuotas = Boolean(agent.accountQuotas && agent.accountQuotas.length > 0);
    if (!hasAccountQuotas && agent.id !== "antigravity" && agent.profiles && agent.profiles.length > 0) {
      const chips = agent.profiles
        .map((profile) => {
          const emailPart = profile.email ? ` (${profile.email})` : "";
          const notePart = profile.note ? ` [${profile.note}]` : "";
          if (profile.isActive) {
            return c.green(`● ${profile.alias}${emailPart}${notePart}`);
          }
          return c.dim(`○ ${profile.alias}${emailPart}${notePart}`);
        })
        .join("   ");
      lines.push(`  账号  ${chips}`);
    }

    // Quota / Reset windows (multi-account breakdown when available)
    if (agent.accountQuotas && agent.accountQuotas.length > 0) {
      for (const aq of agent.accountQuotas) {
        const tag = aq.isActive ? c.green("当前") : c.dim("缓存");
        const emailPart = aq.email ? c.dim(` (${aq.email})`) : "";
        lines.push(`  账号  ${c.bold(aq.alias)}${emailPart} [${tag}]`);
        if (aq.windows.length > 0) {
          for (const win of aq.windows) {
            lines.push(`    ${formatWindowLine(win)}`);
          }
        } else {
          lines.push(c.dim("    尚未拉取配额（切到此号后自动记录）"));
        }
      }
    } else if (agent.windows.length > 0) {
      for (const win of agent.windows) {
        lines.push(`  重置  ${formatWindowLine(win)}`);
      }
    }

    for (const note of agent.notes) {
      lines.push(c.dim(`  说明  ${note}`));
    }
    lines.push("");
  }

  return lines.join("\n").trimEnd();
}

function escapeCsvCell(value: string | number | boolean | undefined | null): string {
  if (value === undefined || value === null) return "";
  const str = String(value);
  if (str.includes(",") || str.includes('"') || str.includes("\n")) {
    return `"${str.replaceAll('"', '""')}"`;
  }
  return str;
}

export function renderUsageCsv(dashboard: UsageDashboard, showAll = false): string {
  const header = [
    "agent_id",
    "name",
    "installed",
    "account",
    "auth_status",
    "tokens_5h",
    "cost_5h_usd",
    "tokens_today",
    "cost_today_usd",
    "tokens_7d",
    "cost_7d_usd",
    "min_remaining_percent",
    "next_reset_at",
    "last_activity_at",
  ];
  const rows = [header.join(",")];
  const targets = showAll ? dashboard.agents : dashboard.agents.filter((a) => a.installed);
  for (const agent of targets) {
    const exactWindows = agent.windows.filter((w) => typeof w.remainingPercent === "number");
    const minRemaining =
      exactWindows.length > 0
        ? Math.min(...exactWindows.map((w) => w.remainingPercent as number))
        : "";
    const nextReset = agent.windows.find((w) => w.resetsAt)?.resetsAt ?? "";
    rows.push(
      [
        agent.id,
        agent.name,
        agent.installed,
        agent.accountLabel ?? "",
        agent.authStatus ?? "",
        agent.usage.last5h?.totalTokens ?? "",
        agent.usage.last5h?.estimatedCostUsd ?? "",
        agent.usage.today?.totalTokens ?? "",
        agent.usage.today?.estimatedCostUsd ?? "",
        agent.usage.last7d?.totalTokens ?? "",
        agent.usage.last7d?.estimatedCostUsd ?? "",
        minRemaining,
        nextReset,
        agent.lastActivityAt ?? "",
      ]
        .map(escapeCsvCell)
        .join(","),
    );
  }
  return rows.join("\n");
}
