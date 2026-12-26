import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { evaluateQuotaAlerts, findBestSwitchTarget } from "../src/agents/quota-alerts.ts";
import { parseAgyUsageJsonOutput, scanAllAgents } from "../src/agents/scanner.ts";
import { hydrateCachedWindowsGeneric } from "../src/agents/scanners/common.ts";
import { createDefaultConfig } from "../src/config.ts";
import { renderUsageCsv } from "../src/format.ts";
import type { AgentUsageReport } from "../src/types.ts";

test("findBestSwitchTarget picks non-active profile with highest bottleneck remaining quota", () => {
  const agent: AgentUsageReport = {
    id: "antigravity",
    name: "Antigravity (agy)",
    category: "hybrid",
    installed: true,
    surfaces: {},
    usage: {},
    windows: [],
    profiles: [
      {
        alias: "work",
        isActive: true,
        windows: [{ label: "5h", remainingPercent: 10, usedPercent: 90, source: "exact" }],
      },
      {
        alias: "team",
        isActive: false,
        windows: [
          { label: "5h", remainingPercent: 80, usedPercent: 20, source: "exact" },
          { label: "7d", remainingPercent: 25, usedPercent: 75, source: "exact" },
        ],
      },
      {
        alias: "personal",
        isActive: false,
        windows: [
          { label: "5h", remainingPercent: 70, usedPercent: 30, source: "exact" },
          { label: "7d", remainingPercent: 65, usedPercent: 35, source: "exact" },
        ],
      },
    ],
    notes: [],
  };

  const best = findBestSwitchTarget(agent);
  assert.ok(best);
  assert.equal(best.alias, "personal");
  assert.equal(best.remainingPercent, 65);
  assert.equal(best.windowLabel, "7d");
});

test("evaluateQuotaAlerts respects alertSnoozeUntil", () => {
  const sagyDir = fs.mkdtempSync(path.join(os.tmpdir(), "amgr-snooze-"));
  try {
    const nowMs = Date.parse("2026-12-22T06:00:00Z");
    const config = createDefaultConfig();
    config.lowQuotaAlertPercent = 15;
    config.alertSnoozeUntil = new Date(nowMs + 3600_000).toISOString();

    const agent: AgentUsageReport = {
      id: "claude-code",
      name: "Claude Code",
      category: "hybrid",
      installed: true,
      surfaces: {},
      usage: {},
      windows: [{ label: "5h", remainingPercent: 8, usedPercent: 92, source: "exact" }],
      notes: [],
    };

    const res = evaluateQuotaAlerts([agent], config, sagyDir, { persist: true, nowMs });
    assert.equal(res.hasLowQuota, true);
    assert.equal(res.snoozedUntil, config.alertSnoozeUntil);
    assert.equal(res.newAlerts.length, 0);
  } finally {
    fs.rmSync(sagyDir, { recursive: true, force: true });
  }
});

test("scanAllAgents produces 30-day trend without inflating 7d usage and reads Cursor email", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "amgr-30d-"));
  const fakeBin = path.join(fakeHome, "bin");
  const fakeApps = path.join(fakeHome, "Applications");
  const sagyDir = path.join(fakeHome, ".config", "agent-manager");
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(fakeApps, { recursive: true });
  fs.mkdirSync(sagyDir, { recursive: true });

  const nowMs = Date.parse("2026-12-22T12:00:00Z");

  try {
    fs.writeFileSync(path.join(fakeBin, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const projDir = path.join(fakeHome, ".claude", "projects", "p1");
    fs.mkdirSync(projDir, { recursive: true });
    fs.writeFileSync(
      path.join(projDir, "old-and-new.jsonl"),
      [
        // 15 days ago -> in 30d trend, NOT in last7d
        JSON.stringify({
          timestamp: new Date(nowMs - 15 * 24 * 3600 * 1000).toISOString(),
          message: { id: "m_old", usage: { input_tokens: 4000, output_tokens: 1000 } },
        }),
        // 1 day ago -> in both
        JSON.stringify({
          timestamp: new Date(nowMs - 1 * 24 * 3600 * 1000).toISOString(),
          message: { id: "m_new", usage: { input_tokens: 200, output_tokens: 100 } },
        }),
      ].join("\n"),
    );

    // Installed Cursor with auth email
    fs.mkdirSync(path.join(fakeApps, "Cursor.app"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".cursor"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".cursor", "auth.json"),
      JSON.stringify({ email: "dev@example.com" }),
    );

    // Uninstalled Qwen Code with leftover config -> must NOT be marked installed
    fs.mkdirSync(path.join(fakeHome, ".qwen"), { recursive: true });
    fs.writeFileSync(
      path.join(fakeHome, ".qwen", "oauth_creds.json"),
      JSON.stringify({ email: "ghost@example.com" }),
    );

    const dashboard = scanAllAgents({
      homeDir: fakeHome,
      sagyDir,
      config: createDefaultConfig(),
      nowMs,
      pathDirs: [fakeBin],
      applicationsDirs: [fakeApps],
      checkLiveCliAuth: false,
      checkLiveQuota: false,
    });

    const claude = dashboard.agents.find((a) => a.id === "claude-code");
    assert.ok(claude);
    assert.equal(claude.usage.last7d?.totalTokens, 300);
    assert.equal(claude.dailyTrend?.length, 7);
    assert.equal(claude.dailyTrend30?.length, 30);
    const total30 = (claude.dailyTrend30 ?? []).reduce((sum, p) => sum + p.totalTokens, 0);
    assert.equal(total30, 5300);

    const cursor = dashboard.agents.find((a) => a.id === "cursor");
    assert.ok(cursor);
    assert.equal(cursor.installed, true);
    assert.equal(cursor.accountLabel, "dev@example.com");
    assert.equal(cursor.authStatus, "authenticated");

    const qwen = dashboard.agents.find((a) => a.id === "qwen-code");
    assert.ok(qwen);
    assert.equal(qwen.installed, false);
    assert.equal(qwen.accountLabel, undefined);

    const csv = renderUsageCsv(dashboard, false);
    assert.ok(csv.startsWith("agent_id,name,installed,"));
    assert.ok(csv.includes("claude-code,Claude Code,true,"));
    assert.ok(csv.includes("cursor,Cursor,true,dev@example.com"));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("CLI alerts snooze and config alert-snooze work cleanly", () => {
  const sagyDir = fs.mkdtempSync(path.join(os.tmpdir(), "amgr-cli-snooze-"));
  const cliPath = path.resolve("bin/agent-manager.mjs");
  try {
    const res1 = spawnSync(process.execPath, [cliPath, "alerts", "snooze", "90", "--json"], {
      env: { ...process.env, AGENT_MANAGER_HOME: sagyDir },
      encoding: "utf8",
    });
    assert.equal(res1.status, 0, res1.stderr);
    const parsed1 = JSON.parse(res1.stdout) as { snoozedUntil: string | null };
    assert.ok(parsed1.snoozedUntil);

    const res2 = spawnSync(process.execPath, [cliPath, "alerts", "snooze", "off", "--json"], {
      env: { ...process.env, AGENT_MANAGER_HOME: sagyDir },
      encoding: "utf8",
    });
    assert.equal(res2.status, 0, res2.stderr);
    const parsed2 = JSON.parse(res2.stdout) as { snoozedUntil: string | null };
    assert.equal(parsed2.snoozedUntil, null);

    const res3 = spawnSync(
      process.execPath,
      [cliPath, "usage", "--export", "csv", "--no-auth-check", "--no-live-quota"],
      {
        env: { ...process.env, AGENT_MANAGER_HOME: sagyDir },
        encoding: "utf8",
      },
    );
    assert.equal(res3.status, 0, res3.stderr);
    assert.ok(res3.stdout.startsWith("agent_id,name,installed,"));
  } finally {
    fs.rmSync(sagyDir, { recursive: true, force: true });
  }
});

test("parseAgyUsageJsonOutput marks disabled 5h bucket as disabled instead of 100% remaining", () => {
  const nowMs = Date.parse("2026-12-22T06:32:00Z");
  const payload = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Claude and GPT models",
            description: "Models within this group: Claude Opus 5.5, Claude Sonnet 5.5",
            buckets: [
              {
                id: "3p-weekly",
                name: "Weekly Limit Remaining",
                window: "weekly",
                remaining_fraction: 0,
                reset_time: "2026-12-26T02:39:14Z",
              },
              {
                id: "3p-5h",
                name: "Five Hour Limit Remaining",
                description:
                  "You have hit your weekly limit, the 5-hour limit does not currently apply.",
                window: "5h",
                disabled: true,
                remaining_fraction: 1,
              },
            ],
          },
        ],
      },
    },
  });

  const parsed = parseAgyUsageJsonOutput(payload, nowMs);
  assert.ok(parsed);
  const w5h = parsed.windows.find((w) => w.label.includes("5h"));
  const w7d = parsed.windows.find((w) => w.label.includes("7d"));
  assert.ok(w5h);
  assert.ok(w7d);
  assert.equal(w5h.disabled, true);
  assert.equal(w5h.remainingPercent, undefined);
  assert.equal(w5h.usedPercent, undefined);
  assert.equal(w5h.resetsInText, "周额度已用尽");
  assert.equal(w7d.remainingPercent, 0);
});

test("hydrateCachedWindowsGeneric unlocks weekly-disabled 5h bucket once sibling 7d resets", () => {
  const nowMs = Date.parse("2026-12-25T08:14:00Z");
  const hydrated = hydrateCachedWindowsGeneric(
    [
      {
        label: "Gemini · 5h",
        disabled: true,
        resetsInText: "周额度已用尽",
        detail: "You have hit your weekly limit, the 5-hour limit does not currently apply.",
      },
      {
        label: "Gemini · 7d",
        usedPercent: 100,
        resetsAt: "2026-12-24T12:00:00Z",
      },
      {
        label: "Claude · 5h",
        disabled: true,
        resetsInText: "周额度已用尽",
        detail: "You have hit your weekly limit, the 5-hour limit does not currently apply.",
      },
      {
        label: "Claude · 7d",
        usedPercent: 100,
        resetsAt: "2026-12-26T02:42:00Z",
      },
    ],
    nowMs,
  );

  const gemini5h = hydrated.find((w) => w.label === "Gemini · 5h");
  const gemini7d = hydrated.find((w) => w.label === "Gemini · 7d");
  const claude5h = hydrated.find((w) => w.label === "Claude · 5h");
  const claude7d = hydrated.find((w) => w.label === "Claude · 7d");

  assert.ok(gemini5h && gemini7d && claude5h && claude7d);
  // Gemini 7d has reset -> Gemini 5h must also recover to 100% / 已重置
  assert.equal(gemini7d.remainingPercent, 100);
  assert.equal(gemini7d.resetsInText, "已重置");
  assert.equal(gemini5h.disabled, undefined);
  assert.equal(gemini5h.remainingPercent, 100);
  assert.equal(gemini5h.usedPercent, 0);
  assert.equal(gemini5h.resetsInText, "已重置");

  // Claude 7d has NOT reset yet -> Claude 5h remains disabled
  assert.equal(claude7d.remainingPercent, 0);
  assert.equal(claude5h.disabled, true);
  assert.equal(claude5h.resetsInText, "周额度已用尽");

  // Non-weekly disabled reason must stay disabled even if sibling 7d resets
  const nonWeekly = hydrateCachedWindowsGeneric(
    [
      {
        label: "Gemini · 5h",
        disabled: true,
        resetsInText: "已禁用",
        detail: "Not available on current plan",
      },
      {
        label: "Gemini · 7d",
        usedPercent: 100,
        resetsAt: "2026-12-24T12:00:00Z",
      },
    ],
    nowMs,
  );
  const nonWeekly5h = nonWeekly.find((w) => w.label === "Gemini · 5h");
  assert.equal(nonWeekly5h?.disabled, true);
  assert.equal(nonWeekly5h?.resetsInText, "已禁用");
});
