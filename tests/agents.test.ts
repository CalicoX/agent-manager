import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  computeConfiguredReset,
  computeRollingBlockReset,
  formatCountdown,
  formatTokens,
} from "../src/agents/reset-calc.ts";
import { parseAgyUsageJsonOutput, scanAllAgents } from "../src/agents/scanner.ts";
import { createDefaultConfig } from "../src/config.ts";
import { renderUsageDashboard } from "../src/format.ts";

test("formatCountdown and formatTokens format readable strings", () => {
  assert.equal(formatCountdown(0), "已重置");
  assert.equal(formatCountdown(90 * 60), "1h 30m");
  assert.equal(formatCountdown(26 * 3600), "1d 2h");
  assert.equal(formatTokens(1_550_000), "1.55M");
  assert.equal(formatTokens(12_400), "12.4K");
  assert.equal(formatTokens(420), "420");
});

test("computeRollingBlockReset tracks 5-hour rolling blocks accurately", () => {
  const t0 = Date.parse("2026-12-16T02:00:00Z");
  const t1 = Date.parse("2026-12-16T03:00:00Z");
  const t2 = Date.parse("2026-12-16T08:30:00Z"); // starts a brand new block after t0+5h (07:00Z)
  const now = Date.parse("2026-12-16T10:00:00Z");

  const block = computeRollingBlockReset([t0, t1, t2], 5, now);
  assert.ok(block);
  assert.equal(block.blockStartMs, t2);
  assert.equal(block.resetsAtMs, t2 + 5 * 3600 * 1000);
});

test("computeConfiguredReset computes next monthly reset date", () => {
  const now = Date.parse("2026-12-16T10:00:00Z");
  const win = computeConfiguredReset(
    { kind: "monthly", dayOfMonth: 1, hour: 0, minute: 0 },
    now,
  );
  assert.ok(win);
  assert.equal(win.resetsAt, "2027-01-01T00:00:00.000Z");
  assert.equal(win.source, "configured");
});

test("scanAllAgents discovers installed agents and parses Claude, Codex, Antigravity, and OpenCode logs", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-home-"));
  const fakeBin = path.join(fakeHome, "bin");
  const fakeApps = path.join(fakeHome, "Applications");
  const sagyDir = path.join(fakeHome, ".config", "sagy");
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(fakeApps, { recursive: true });
  fs.mkdirSync(path.join(sagyDir, "telemetry"), { recursive: true });

  const nowMs = Date.parse("2026-12-16T08:00:00Z");

  try {
    // Fake executables & app bundles
    for (const bin of ["agy", "claude", "codex", "opencode"]) {
      const binPath = path.join(fakeBin, bin);
      fs.writeFileSync(binPath, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    }
    fs.mkdirSync(path.join(fakeApps, "Antigravity.app"), { recursive: true });
    fs.mkdirSync(path.join(fakeApps, "Cursor.app"), { recursive: true });

    // 1. Claude Code JSONL + statusLine telemetry
    const claudeProj = path.join(fakeHome, ".claude", "projects", "demo-proj");
    fs.mkdirSync(claudeProj, { recursive: true });
    fs.writeFileSync(
      path.join(claudeProj, "session1.jsonl"),
      [
        JSON.stringify({
          timestamp: new Date(nowMs - 30 * 60 * 1000).toISOString(),
          message: {
            id: "msg_1",
            usage: {
              input_tokens: 1000,
              output_tokens: 500,
              cache_read_input_tokens: 2000,
              cache_creation_input_tokens: 300,
            },
          },
        }),
        // Duplicate message id (streaming chunk) must be deduplicated
        JSON.stringify({
          timestamp: new Date(nowMs - 30 * 60 * 1000).toISOString(),
          message: {
            id: "msg_1",
            usage: { input_tokens: 1000, output_tokens: 500 },
          },
        }),
      ].join("\n"),
    );

    fs.writeFileSync(
      path.join(sagyDir, "telemetry", "claude-code.json"),
      JSON.stringify({
        updatedAt: new Date(nowMs - 60_000).toISOString(),
        rate_limits: {
          five_hour: {
            used_percentage: 27.5,
            resets_at: Math.floor((nowMs + 2 * 3600 * 1000) / 1000),
          },
          seven_day: {
            used_percentage: 42.0,
            resets_at: Math.floor((nowMs + 3 * 24 * 3600 * 1000) / 1000),
          },
        },
      }),
    );

    // 2. Codex CLI session JSONL with official rate_limits
    const codexSess = path.join(fakeHome, ".codex", "sessions", "2026", "12");
    fs.mkdirSync(codexSess, { recursive: true });
    fs.writeFileSync(
      path.join(codexSess, "rollout-1.jsonl"),
      JSON.stringify({
        timestamp: new Date(nowMs - 15 * 60 * 1000).toISOString(),
        payload: {
          type: "token_count",
          info: {
            last_token_usage: {
              input_tokens: 4000,
              output_tokens: 1000,
              cached_input_tokens: 500,
            },
          },
          rate_limits: {
            primary: {
              used_percent: 18,
              window_minutes: 300,
              resets_at: Math.floor((nowMs + 4 * 3600 * 1000) / 1000),
            },
            secondary: {
              used_percent: 9,
              window_minutes: 10080,
              resets_at: Math.floor((nowMs + 5 * 24 * 3600 * 1000) / 1000),
            },
          },
        },
      }),
    );

    // 3. Antigravity brain transcript
    const agyConv = path.join(fakeHome, ".gemini", "antigravity-cli", "brain", "conv-1");
    fs.mkdirSync(agyConv, { recursive: true });
    fs.writeFileSync(
      path.join(agyConv, "transcript.jsonl"),
      JSON.stringify({
        timestamp: new Date(nowMs - 60 * 60 * 1000).toISOString(),
        role: "assistant",
      }),
    );

    // 4. OpenCode message JSON
    const ocMsgDir = path.join(fakeHome, ".local", "share", "opencode", "storage", "message", "s1");
    fs.mkdirSync(ocMsgDir, { recursive: true });
    fs.writeFileSync(
      path.join(ocMsgDir, "m1.json"),
      JSON.stringify({
        sessionID: "s1",
        time: { created: nowMs - 20 * 60 * 1000 },
        tokens: { input: 700, output: 300, cache: { read: 100, write: 0 } },
      }),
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

    assert.equal(dashboard.installedCount, 5); // antigravity, claude-code, codex, opencode, cursor

    const claude = dashboard.agents.find((a) => a.id === "claude-code")!;
    assert.equal(claude.installed, true);
    assert.equal(claude.usage.last5h?.totalTokens, 3800);
    assert.equal(claude.usage.last5h?.turns, 1); // deduplicated
    assert.equal(claude.windows[0].label, "5h");
    assert.equal(claude.windows[0].usedPercent, 27.5);
    assert.equal(claude.windows[0].source, "exact");

    const codex = dashboard.agents.find((a) => a.id === "codex")!;
    assert.equal(codex.installed, true);
    assert.equal(codex.usage.last5h?.totalTokens, 5500);
    assert.equal(codex.windows[0].usedPercent, 18);
    assert.equal(codex.windows[1].label, "7d");

    const agy = dashboard.agents.find((a) => a.id === "antigravity")!;
    assert.equal(agy.installed, true);
    assert.equal(agy.usage.last5h?.turns, 1);
    assert.equal(agy.windows[0].label, "5h");
    assert.equal(agy.windows[0].resetsInText, "4h");

    const opencode = dashboard.agents.find((a) => a.id === "opencode")!;
    assert.equal(opencode.usage.last5h?.totalTokens, 1100);

    const rendered = renderUsageDashboard(dashboard);
    assert.match(rendered, /Claude Code/);
    assert.match(rendered, /OpenAI Codex/);
    assert.match(rendered, /Antigravity/);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("scanAllAgents ignores leftover config dirs when neither CLI nor .app is installed", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-clean-"));
  const fakeBin = path.join(fakeHome, "bin");
  const fakeApps = path.join(fakeHome, "Applications");
  const sagyDir = path.join(fakeHome, ".config", "sagy");
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(fakeApps, { recursive: true });
  fs.mkdirSync(sagyDir, { recursive: true });

  try {
    // Create leftover config directories ONLY (no binaries, no .app bundles)
    fs.mkdirSync(path.join(fakeHome, ".claude"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".codex"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".cursor"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".codeium", "windsurf"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".gemini", "antigravity-cli"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, "Library", "Application Support", "Trae"), { recursive: true });

    // Install ONE real desktop app in a subfolder and ONE real CLI
    fs.mkdirSync(path.join(fakeApps, "AI", "Trae CN.app"), { recursive: true });
    fs.writeFileSync(path.join(fakeBin, "qwen"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });

    const dashboard = scanAllAgents({
      homeDir: fakeHome,
      sagyDir,
      config: createDefaultConfig(),
      nowMs: Date.now(),
      pathDirs: [fakeBin],
      applicationsDirs: [fakeApps],
      checkLiveCliAuth: false,
    });

    const installedIds = dashboard.agents.filter((a) => a.installed).map((a) => a.id).sort();
    assert.deepEqual(installedIds, ["qwen-code", "trae"]);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("parseAgyUsageJsonOutput parses official agy usage --json 5h and 7d groups cleanly", () => {
  const nowMs = Date.parse("2026-12-16T08:00:00Z");
  const sampleJson = JSON.stringify({
    command: {
      name: "usage",
      status: "SUCCESS",
      data: {
        groups: [
          {
            id: "gemini-models",
            description: "Gemini models",
            buckets: [
              {
                id: "five_hour",
                window: "5h",
                remaining_fraction: 0.82,
                reset_time: "2026-12-16T11:30:00Z",
              },
              {
                id: "weekly",
                window: "7d",
                remaining_fraction: 0.28,
                reset_time: "2026-12-21T08:00:00Z",
              },
            ],
          },
          {
            id: "claude-gpt-models",
            description: "Claude and GPT models",
            buckets: [
              {
                id: "five_hour",
                window: "5h",
                remaining_fraction: 1.0,
                reset_time: "1970-01-01T00:00:00Z",
              },
              {
                id: "weekly",
                window: "7d",
                remaining_fraction: 0.5,
                reset_time: "2026-12-22T08:00:00Z",
              },
            ],
          },
        ],
      },
    },
  });

  const parsed = parseAgyUsageJsonOutput(sampleJson, nowMs);
  assert.ok(parsed);
  assert.equal(parsed.windows.length, 4);
  assert.equal(parsed.windows[0].label, "Gemini · 5h");
  assert.equal(parsed.windows[0].usedPercent, 18);
  assert.equal(parsed.windows[0].resetsInText, "3h 30m");
  assert.equal(parsed.windows[0].source, "exact");

  assert.equal(parsed.windows[1].label, "Gemini · 7d");
  assert.equal(parsed.windows[1].usedPercent, 72);
  assert.equal(parsed.windows[1].resetsInText, "5d");

  assert.equal(parsed.windows[2].label, "Claude/GPT · 5h");
  assert.equal(parsed.windows[2].usedPercent, 0);
  assert.equal(parsed.windows[2].resetsInText, "未使用（满额）");

  assert.equal(parsed.windows[3].label, "Claude/GPT · 7d");
  assert.equal(parsed.windows[3].usedPercent, 50);
  assert.equal(parsed.windows[3].resetsInText, "6d");
});

test("scanAllAgents returns per-account quotas for both Antigravity profiles and resets expired cached windows", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-multi-"));
  const fakeBin = path.join(fakeHome, "bin");
  const fakeApps = path.join(fakeHome, "Applications");
  const sagyDir = path.join(fakeHome, ".config", "sagy");
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(fakeApps, { recursive: true });
  fs.mkdirSync(path.join(sagyDir, "telemetry"), { recursive: true });

  const nowMs = Date.parse("2026-12-16T09:00:00Z");

  try {
    fs.writeFileSync(path.join(fakeBin, "agy"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    fs.writeFileSync(
      path.join(sagyDir, "profiles.json"),
      JSON.stringify({
        version: 1,
        activeAlias: "work",
        previousAlias: "personal",
        profiles: [
          { alias: "personal", createdAt: "2026-12-15T00:00:00Z", updatedAt: "2026-12-15T00:00:00Z" },
          { alias: "work", createdAt: "2026-12-15T00:00:00Z", updatedAt: "2026-12-15T00:00:00Z" },
        ],
      }),
    );

    fs.writeFileSync(
      path.join(sagyDir, "telemetry", "antigravity-accounts.json"),
      JSON.stringify({
        accounts: {
          work: {
            updatedAt: new Date(nowMs - 20_000).toISOString(),
            windows: [
              { label: "Gemini · 5h", usedPercent: 18, resetsAt: "2026-12-16T12:00:00Z" },
            ],
          },
          personal: {
            updatedAt: new Date(nowMs - 600_000).toISOString(),
            windows: [
              // Already past reset time -> should show 0% 已重置
              { label: "Gemini · 5h", usedPercent: 95, resetsAt: "2026-12-16T08:00:00Z" },
              // Still active -> should recalculate countdown
              { label: "Gemini · 7d", usedPercent: 40, resetsAt: "2026-12-18T09:00:00Z" },
            ],
          },
        },
      }),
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

    const agy = dashboard.agents.find((a) => a.id === "antigravity")!;
    assert.ok(agy.accountQuotas);
    assert.equal(agy.accountQuotas.length, 2);
    // Active account is sorted first
    assert.equal(agy.accountQuotas[0].alias, "work");
    assert.equal(agy.accountQuotas[0].isActive, true);
    assert.equal(agy.accountQuotas[0].windows[0].usedPercent, 18);

    assert.equal(agy.accountQuotas[1].alias, "personal");
    assert.equal(agy.accountQuotas[1].isActive, false);
    assert.equal(agy.accountQuotas[1].windows[0].usedPercent, 0);
    assert.equal(agy.accountQuotas[1].windows[0].resetsInText, "已重置");
    assert.equal(agy.accountQuotas[1].windows[1].usedPercent, 40);
    assert.equal(agy.accountQuotas[1].windows[1].resetsInText, "2d");
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
