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

const sagyDir = process.env.SAGY_HOME
  ? process.env.SAGY_HOME
  : path.join(os.homedir(), ".config", "sagy");
const telemetryDir = path.join(sagyDir, "telemetry");
fs.mkdirSync(telemetryDir, { recursive: true, mode: 0o700 });

const record = {
  updatedAt: new Date().toISOString(),
  model: payload.model?.display_name ?? payload.model?.id ?? null,
  rate_limits: payload.rate_limits ?? null,
};

const target = path.join(telemetryDir, "claude-code.json");
const tmp = `${target}.tmp.${process.pid}`;
fs.writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
fs.renameSync(tmp, target);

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
