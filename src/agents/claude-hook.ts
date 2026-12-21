import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ensureDirSecure, writeJsonAtomic } from "../config.ts";

export interface ClaudeHookStatus {
  enabled: boolean;
  settingsPath: string;
  hookPath: string;
  currentCommand?: string;
  managedBySagy: boolean;
}

const HOOK_FILENAME = "sagy-claude-hook.mjs";

function getClaudeSettingsPath(homeDir: string): string {
  return path.join(homeDir, ".claude", "settings.json");
}

function getManagedHookPath(sagyDir: string): string {
  return path.join(sagyDir, "hooks", HOOK_FILENAME);
}

function findBundledHookSource(): string | null {
  const baseDir = path.resolve(import.meta.dirname, "..", "..");
  const candidates = [
    path.join(baseDir, "integrations", "claude-statusline", HOOK_FILENAME),
    path.resolve(import.meta.dirname, "..", "..", "..", "integrations", "claude-statusline", HOOK_FILENAME),
  ];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function readJsonObject(filePath: string): Record<string, unknown> {
  if (!fs.existsSync(filePath)) return {};
  const raw = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`无法解析配置文件为对象: ${filePath}`);
  }
  return raw as Record<string, unknown>;
}

export function getClaudeHookStatus(
  sagyDir: string,
  homeDir = os.homedir(),
): ClaudeHookStatus {
  const settingsPath = getClaudeSettingsPath(homeDir);
  const hookPath = getManagedHookPath(sagyDir);
  let currentCommand: string | undefined;

  if (fs.existsSync(settingsPath)) {
    try {
      const settings = readJsonObject(settingsPath);
      const statusLine = settings.statusLine as Record<string, unknown> | undefined;
      if (statusLine && typeof statusLine.command === "string") {
        currentCommand = statusLine.command;
      }
    } catch {
      // ignore invalid JSON in status check
    }
  }

  const managedBySagy = Boolean(
    currentCommand && currentCommand.includes(HOOK_FILENAME),
  );

  return {
    enabled: managedBySagy,
    settingsPath,
    hookPath,
    currentCommand,
    managedBySagy,
  };
}

function shellSingleQuote(value: string): string {
  return `'${value.replaceAll("'", "'\\''")}'`;
}

export function enableClaudeHook(
  sagyDir: string,
  homeDir = os.homedir(),
  nodeExecPath = process.execPath,
): ClaudeHookStatus {
  const sourcePath = findBundledHookSource();
  if (!sourcePath) {
    throw new Error(`未找到内置 Claude Code Hook 脚本 (${HOOK_FILENAME})`);
  }

  const hookPath = getManagedHookPath(sagyDir);
  ensureDirSecure(path.dirname(hookPath));
  fs.copyFileSync(sourcePath, hookPath);
  fs.chmodSync(hookPath, 0o755);

  const settingsPath = getClaudeSettingsPath(homeDir);
  ensureDirSecure(path.dirname(settingsPath));

  const settings = readJsonObject(settingsPath);
  if (fs.existsSync(settingsPath)) {
    const backupPath = `${settingsPath}.sagy-backup`;
    if (!fs.existsSync(backupPath)) {
      fs.copyFileSync(settingsPath, backupPath);
    }
  }

  const nodePart = nodeExecPath.includes(" ") ? shellSingleQuote(nodeExecPath) : nodeExecPath;
  const hookPart = hookPath.includes(" ") ? shellSingleQuote(hookPath) : hookPath;
  settings.statusLine = {
    type: "command",
    command: `${nodePart} ${hookPart}`,
  };

  writeJsonAtomic(settingsPath, settings);
  return getClaudeHookStatus(sagyDir, homeDir);
}

export function disableClaudeHook(
  sagyDir: string,
  homeDir = os.homedir(),
): ClaudeHookStatus {
  const settingsPath = getClaudeSettingsPath(homeDir);
  if (fs.existsSync(settingsPath)) {
    const settings = readJsonObject(settingsPath);
    const statusLine = settings.statusLine as Record<string, unknown> | undefined;
    const cmd = typeof statusLine?.command === "string" ? statusLine.command : "";
    if (cmd.includes(HOOK_FILENAME)) {
      delete settings.statusLine;
      writeJsonAtomic(settingsPath, settings);
    }
  }
  return getClaudeHookStatus(sagyDir, homeDir);
}
