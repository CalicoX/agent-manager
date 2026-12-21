#!/usr/bin/env node
/**
 * Optional Claude Code statusLine pass-through hook for sagy.
 *
 * Add to ~/.claude/settings.json:
 *   {
 *     "statusLine": {
 *       "type": "command",
 *       "command": "node /absolute/path/to/sagy/integrations/claude-statusline/sagy-claude-hook.mjs"
 *     }
 *   }
 *
 * Reads Claude Code's official statusLine JSON from stdin, caches `rate_limits`
 * into ~/.config/sagy/telemetry/claude-code.json, and prints a compact status line.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const chunks = [];
for await (const chunk of process.stdin) {
  chunks.push(chunk);
}
const raw = Buffer.concat(chunks).toString("utf8").trim();
if (!raw) process.exit(0);

let payload;
try {
  payload = JSON.parse(raw);
} catch {
  process.exit(0);
}

const sagyDir = process.env.AGENT_MANAGER_HOME
  ? process.env.AGENT_MANAGER_HOME
  : process.env.SAGY_HOME
    ? process.env.SAGY_HOME
    : fs.existsSync(path.join(os.homedir(), ".config", "agent-manager")) ||
        !fs.existsSync(path.join(os.homedir(), ".config", "sagy"))
      ? path.join(os.homedir(), ".config", "agent-manager")
      : path.join(os.homedir(), ".config", "sagy");
const telemetryDir = path.join(sagyDir, "telemetry");
fs.mkdirSync(telemetryDir, { recursive: true, mode: 0o700 });

const nowIso = new Date().toISOString();
const record = {
  updatedAt: nowIso,
  model: payload.model?.display_name ?? payload.model?.id ?? null,
  rate_limits: payload.rate_limits ?? null,
};

const target = path.join(telemetryDir, "claude-code.json");
const tmp = `${target}.tmp.${process.pid}`;
fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
fs.renameSync(tmp, target);

// Also cache into per-account telemetry map so multi-account Claude profiles keep their own windows.
if (payload.rate_limits) {
  let activeAlias = "__default__";
  try {
    const profilesPath = path.join(sagyDir, "profiles.json");
    if (fs.existsSync(profilesPath)) {
      const store = JSON.parse(fs.readFileSync(profilesPath, "utf8"));
      const alias =
        store?.agents?.["claude-code"]?.activeAlias ??
        (typeof store?.activeAlias === "string" ? store.activeAlias : null);
      if (alias) activeAlias = alias;
    }
  } catch {
    // ignore
  }

  const accountsPath = path.join(telemetryDir, "claude-code-accounts.json");
  let accountsData = { accounts: {} };
  try {
    if (fs.existsSync(accountsPath)) {
      const parsed = JSON.parse(fs.readFileSync(accountsPath, "utf8"));
      if (parsed && typeof parsed.accounts === "object") accountsData = parsed;
    }
  } catch {
    accountsData = { accounts: {} };
  }

  const windows = [];
  if (payload.rate_limits.five_hour) {
    const fh = payload.rate_limits.five_hour;
    windows.push({
      label: "5h",
      usedPercent: typeof fh.used_percentage === "number" ? fh.used_percentage : undefined,
      resetsAt:
        typeof fh.resets_at === "number"
          ? new Date(fh.resets_at > 1e12 ? fh.resets_at : fh.resets_at * 1000).toISOString()
          : typeof fh.resets_at === "string"
            ? fh.resets_at
            : undefined,
    });
  }
  if (payload.rate_limits.seven_day) {
    const sd = payload.rate_limits.seven_day;
    windows.push({
      label: "7d",
      usedPercent: typeof sd.used_percentage === "number" ? sd.used_percentage : undefined,
      resetsAt:
        typeof sd.resets_at === "number"
          ? new Date(sd.resets_at > 1e12 ? sd.resets_at : sd.resets_at * 1000).toISOString()
          : typeof sd.resets_at === "string"
            ? sd.resets_at
            : undefined,
    });
  }
  if (windows.length > 0) {
    accountsData.accounts[activeAlias] = {
      updatedAt: nowIso,
      planNote: record.model ? `Claude (${record.model})` : undefined,
      windows,
    };
    const tmpAcct = `${accountsPath}.tmp.${process.pid}`;
    fs.writeFileSync(tmpAcct, `${JSON.stringify(accountsData, null, 2)}\n`, { mode: 0o600 });
    fs.renameSync(tmpAcct, accountsPath);
  }
}

// Print a clean statusLine back to Claude Code.
const parts = [];
if (record.model) parts.push(record.model);
if (payload.rate_limits?.five_hour?.used_percentage !== undefined) {
  parts.push(`5h ${Math.round(payload.rate_limits.five_hour.used_percentage)}%`);
}
if (payload.rate_limits?.seven_day?.used_percentage !== undefined) {
  parts.push(`7d ${Math.round(payload.rate_limits.seven_day.used_percentage)}%`);
}
if (parts.length > 0) {
  process.stdout.write(parts.join(" · "));
}
