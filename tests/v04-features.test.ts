import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { disableClaudeHook, enableClaudeHook, getClaudeHookStatus } from "../src/agents/claude-hook.ts";
import { evaluateQuotaAlerts } from "../src/agents/quota-alerts.ts";
import { estimateTokenCostUsd, formatCostUsd } from "../src/agents/reset-calc.ts";
import { scanAllAgents } from "../src/agents/scanner.ts";
import { KeychainVault, type KeychainBackend } from "../src/adapters/keychain.ts";
import { createDefaultConfig, getSagyDir } from "../src/config.ts";
import type { AccountSnapshot, AgentUsageReport, EncodedSecret } from "../src/types.ts";

test("estimateTokenCostUsd and formatCostUsd calculate readable estimates", () => {
  const cost = estimateTokenCostUsd("claude-code", {
    inputTokens: 1_000_000,
    outputTokens: 100_000,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    totalTokens: 1_100_000,
    turns: 10,
    sessions: 2,
  });
  assert.equal(cost, 4.5);
  assert.equal(formatCostUsd(cost), "$4.50");
  assert.equal(formatCostUsd(0.002), "<$0.01");
  assert.equal(formatCostUsd(12.34), "$12.3");
});

test("evaluateQuotaAlerts detects low quota with switch suggestion and recovery", () => {
  const sagyDir = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-alerts-"));
  try {
    const config = createDefaultConfig();
    config.lowQuotaAlertPercent = 15;

    const makeAgent = (workRemaining: number, resetsAt: string, resetsInText?: string): AgentUsageReport => ({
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
          windows: [
            {
              label: "Gemini · 5h",
              usedPercent: 100 - workRemaining,
              remainingPercent: workRemaining,
              resetsAt,
              resetsInText,
              source: "exact",
            },
          ],
        },
        {
          alias: "personal",
          isActive: false,
          windows: [
            {
              label: "Gemini · 5h",
              usedPercent: 20,
              remainingPercent: 80,
              resetsAt,
              source: "exact",
            },
          ],
        },
      ],
      notes: [],
    });

    // First scan: low quota -> emits 1 new alert with suggestion
    const r1 = evaluateQuotaAlerts([makeAgent(10, "2026-12-21T10:00:00Z")], config, sagyDir, {
      persist: true,
    });
    assert.equal(r1.hasLowQuota, true);
    assert.equal(r1.alerts.length, 1);
    assert.equal(r1.alerts[0].suggestedAlias, "personal");
    assert.equal(r1.newAlerts.length, 1);
    assert.equal(r1.newAlerts[0].kind, "low");

    // Second scan on same window -> still shows banner, no duplicate push notification
    const r2 = evaluateQuotaAlerts([makeAgent(10, "2026-12-21T10:00:00Z")], config, sagyDir, {
      persist: true,
    });
    assert.equal(r2.hasLowQuota, true);
    assert.equal(r2.newAlerts.length, 0);

    // Reset occurs -> emits recovered alert
    const r3 = evaluateQuotaAlerts([makeAgent(100, "2026-12-21T15:00:00Z", "已重置")], config, sagyDir, {
      persist: true,
    });
    assert.equal(r3.hasLowQuota, false);
    assert.equal(r3.newAlerts.length, 1);
    assert.equal(r3.newAlerts[0].kind, "recovered");
  } finally {
    fs.rmSync(sagyDir, { recursive: true, force: true });
  }
});

test("claude-hook enable/status/disable preserves existing settings and backs up", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-hook-"));
  const sagyDir = path.join(fakeHome, ".config", "sagy");
  const claudeSettings = path.join(fakeHome, ".claude", "settings.json");
  try {
    fs.mkdirSync(path.dirname(claudeSettings), { recursive: true });
    fs.writeFileSync(claudeSettings, JSON.stringify({ model: "claude-sonnet-4" }, null, 2));

    let st = getClaudeHookStatus(sagyDir, fakeHome);
    assert.equal(st.enabled, false);

    st = enableClaudeHook(sagyDir, fakeHome, "/usr/local/bin/node");
    assert.equal(st.enabled, true);
    assert.equal(fs.existsSync(st.hookPath), true);
    assert.equal(fs.existsSync(`${claudeSettings}.sagy-backup`), true);

    const saved = JSON.parse(fs.readFileSync(claudeSettings, "utf8")) as {
      model: string;
      statusLine?: { type: string; command: string };
    };
    assert.equal(saved.model, "claude-sonnet-4");
    assert.equal(saved.statusLine?.type, "command");
    assert.ok(saved.statusLine?.command.includes("sagy-claude-hook.mjs"));

    st = disableClaudeHook(sagyDir, fakeHome);
    assert.equal(st.enabled, false);
    const after = JSON.parse(fs.readFileSync(claudeSettings, "utf8")) as {
      model: string;
      statusLine?: unknown;
    };
    assert.equal(after.model, "claude-sonnet-4");
    assert.equal(after.statusLine, undefined);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("scanAllAgents exposes supportsAutoLogin, custom agentOrder, dailyTrend and estimatedCostUsd", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-features-"));
  const fakeBin = path.join(fakeHome, "bin");
  const fakeApps = path.join(fakeHome, "Applications");
  const sagyDir = path.join(fakeHome, ".config", "sagy");
  const nowMs = Date.parse("2026-12-21T08:00:00Z");

  try {
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.mkdirSync(fakeApps, { recursive: true });
    fs.mkdirSync(sagyDir, { recursive: true });
    for (const bin of ["agy", "claude", "codex"]) {
      fs.writeFileSync(path.join(fakeBin, bin), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }

    const codexSess = path.join(fakeHome, ".codex", "sessions", "2026", "12");
    fs.mkdirSync(codexSess, { recursive: true });
    fs.writeFileSync(
      path.join(codexSess, "s1.jsonl"),
      JSON.stringify({
        timestamp: new Date(nowMs - 3600_000).toISOString(),
        payload: {
          type: "token_count",
          info: {
            last_token_usage: { input_tokens: 10000, output_tokens: 2000, cached_input_tokens: 0 },
          },
        },
      }),
    );

    const config = createDefaultConfig();
    config.agentOrder = ["codex", "claude-code", "antigravity"];

    const dashboard = scanAllAgents({
      homeDir: fakeHome,
      sagyDir,
      config,
      nowMs,
      pathDirs: [fakeBin],
      applicationsDirs: [fakeApps],
      checkLiveCliAuth: false,
      checkLiveQuota: false,
    });

    const installed = dashboard.agents.filter((a) => a.installed);
    assert.deepEqual(
      installed.map((a) => a.id),
      ["codex", "claude-code", "antigravity"],
    );
    assert.equal(installed[0].supportsAutoLogin, true);
    assert.equal(installed[1].supportsAutoLogin, false);
    assert.equal(installed[2].supportsAutoLogin, true);
    assert.ok(installed[0].usage.last5h?.estimatedCostUsd && installed[0].usage.last5h.estimatedCostUsd > 0);
    assert.equal(installed[0].dailyTrend?.length, 7);
    assert.ok((installed[0].dailyTrend?.[6]?.totalTokens ?? 0) === 12000);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("status CLI reports agent-specific header and config CLI supports v0.4 keys", () => {
  const sagyDir = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-cli-v4-"));
  const repoDir = path.resolve(import.meta.dirname, "..");
  try {
    const runCli = (args: string[]) =>
      spawnSync(process.execPath, ["src/cli.ts", ...args], {
        cwd: repoDir,
        env: { ...process.env, SAGY_HOME: sagyDir },
        encoding: "utf8",
      });

    let res = runCli(["status", "--agent", "codex"]);
    assert.equal(res.status, 0, res.stderr);
    assert.doesNotMatch(res.stdout, /Antigravity Desktop/);
    assert.match(res.stdout, /OpenAI Codex/);

    res = runCli(["config", "set", "low-quota-alert", "20"]);
    assert.equal(res.status, 0, res.stderr);
    res = runCli(["config", "set", "quota-alerts", "false"]);
    assert.equal(res.status, 0, res.stderr);
    res = runCli(["config", "set", "agent-order", "codex,antigravity"]);
    assert.equal(res.status, 0, res.stderr);
    res = runCli(["config", "set", "collapsed-agents", "opencode"]);
    assert.equal(res.status, 0, res.stderr);
    res = runCli(["config", "set", "hotkey-toggle", "cmd+shift+s"]);
    assert.equal(res.status, 0, res.stderr);
    res = runCli(["config", "set", "hotkey-switch", "none"]);
    assert.equal(res.status, 0, res.stderr);

    res = runCli(["config", "get", "--json"]);
    assert.equal(res.status, 0, res.stderr);
    const { config } = JSON.parse(res.stdout) as {
      config: {
        lowQuotaAlertPercent: number;
        quotaAlertsEnabled: boolean;
        agentOrder: string[];
        collapsedAgentIds: string[];
        hotkeys: { togglePanel: string; switchAntigravity: string };
      };
    };
    assert.equal(config.lowQuotaAlertPercent, 20);
    assert.equal(config.quotaAlertsEnabled, false);
    assert.deepEqual(config.agentOrder, ["codex", "antigravity"]);
    assert.deepEqual(config.collapsedAgentIds, ["opencode"]);
    assert.equal(config.hotkeys.togglePanel, "cmd+shift+s");
    assert.equal(config.hotkeys.switchAntigravity, "");
  } finally {
    fs.rmSync(sagyDir, { recursive: true, force: true });
  }
});

test("migrates legacy ~/.config/sagy dir and reads legacy sagy.profile Keychain prefix", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "amgr-migrate-"));
  try {
    const legacyDir = path.join(fakeHome, ".config", "sagy");
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, "profiles.json"), JSON.stringify({ version: 2, agents: {} }));

    const resolved = getSagyDir({}, fakeHome);
    assert.equal(resolved, path.join(fakeHome, ".config", "agent-manager"));
    assert.equal(fs.existsSync(path.join(resolved, "profiles.json")), true);
    assert.equal(fs.existsSync(path.join(legacyDir, "profiles.json")), true);

    const store = new Map<string, EncodedSecret>();
    const backend: KeychainBackend = {
      get: (s, a) => store.get(`${s}\0${a}`) ?? null,
      set: (s, a, v) => { store.set(`${s}\0${a}`, v); },
      delete: (s, a) => store.delete(`${s}\0${a}`),
    };
    const legacyVault = new KeychainVault(backend, "sagy.profile", "antigravity");
    const snap: AccountSnapshot = {
      version: 1,
      capturedAt: "2026-12-21T00:00:00Z",
      slots: { unified: { encoding: "utf8", value: "tok" } },
      files: [],
      sqlite: [],
    };
    legacyVault.saveSnapshot("personal", snap);

    const newVault = new KeychainVault(backend, "agent-manager.profile", "antigravity");
    assert.deepEqual(newVault.loadSnapshot("personal"), snap);
    assert.equal(newVault.deleteSnapshot("personal"), true);
    assert.equal(legacyVault.loadSnapshot("personal"), null);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
