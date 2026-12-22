import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { MacDesktopController } from "./adapters/desktop.ts";
import { MacKeychainBackend, validateAlias } from "./adapters/keychain.ts";
import { sendMacNotification } from "./adapters/notify.ts";
import {
  createAccountAdapter,
  getBuiltinAccountSpec,
  hasBuiltinAccountAdapter,
  resolveLoginCommand,
  type AgentAccountAdapter,
} from "./agents/account-adapters.ts";
import { disableClaudeHook, enableClaudeHook, getClaudeHookStatus } from "./agents/claude-hook.ts";
import { evaluateQuotaAlerts, findBestSwitchTarget } from "./agents/quota-alerts.ts";
import { buildMacSearchPathDirs, createDefaultScanEnv, scanAllAgents } from "./agents/scanner.ts";
import {
  createDefaultConfig,
  getAgentProfiles,
  getConfigPath,
  getSagyDir,
  loadConfig,
  saveConfig,
} from "./config.ts";
import { renderUsageCsv, renderUsageDashboard } from "./format.ts";
import { AccountSwitcher } from "./switcher.ts";

interface ParsedArgs {
  command: string;
  positionals: string[];
  flags: Record<string, string | boolean>;
}

const VALUE_FLAGS = new Set(["email", "note", "agent", "export", "format"]);

function parseArgs(argv: string[]): ParsedArgs {
  const positionals: string[] = [];
  const flags: Record<string, string | boolean> = {};

  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "--") {
      positionals.push(...argv.slice(i + 1));
      break;
    }
    if (token.startsWith("--")) {
      const eqIdx = token.indexOf("=");
      if (eqIdx >= 0) {
        flags[token.slice(2, eqIdx)] = token.slice(eqIdx + 1);
      } else {
        const key = token.slice(2);
        const next = argv[i + 1];
        if (next && !next.startsWith("-") && VALUE_FLAGS.has(key)) {
          flags[key] = next;
          i++;
        } else {
          flags[key] = true;
        }
      }
    } else if (token === "-h") {
      flags.help = true;
    } else if (token === "-f") {
      flags.force = true;
    } else if (token === "-j") {
      flags.json = true;
    } else {
      positionals.push(token);
    }
  }

  const command = positionals[0] ?? "";
  return {
    command,
    positionals: positionals.slice(1),
    flags,
  };
}

function printHelp(): void {
  console.log(`agent-manager (amgr) - AI Coding Agent 多账号切换 & 额度监控

用法:
  agent-manager                  在已保存账号间一键互切（默认 Antigravity）
  amgr toggle [选项]             强制执行一键互切（自动同步 CLI + Desktop）
  amgr switch <别名 | - | best>  切换到指定账号（- 切回上一个，best 智能切到最充裕账号）
  amgr use <别名 | - | best>     switch 的别名
  amgr save <别名> [选项]        保存当前已登录的账号快照到 macOS Keychain
  amgr add <别名> [选项]         尝试注销并登录新账号（仅部分 Agent 支持自动登录）
  amgr list / status [--json]    查看已保存的账号及当前生效状态
  amgr edit <别名> [选项]        编辑账号邮箱/备注（不修改凭证）
  amgr usage [--all] [--json] [--export csv|json]
                                 扫描本机所有 AI Agent 软件并统计用量、趋势与重置倒计时
  amgr agents [--all] [--json]   usage 的别名
  amgr alerts snooze <分钟|off>  临时静音低额度通知提醒（如 60、240、off）
  amgr hook claude <cmd>         管理 Claude Code statusLine 钩子（status / enable / disable）
  amgr remove <别名>             删除已保存的账号快照
  amgr rollback                  回滚到上一次切换前的凭证状态
  amgr config get [--json]       查看配置
  amgr config set <key> <value>  修改配置（notifications / refresh-interval / hidden-agents /
                                 agent-order / collapsed-agents / quota-alerts / low-quota-alert /
                                 alert-snooze / hotkey-toggle / hotkey-switch）
  amgr init                      生成默认配置文件 (~/.config/agent-manager/config.json)
  amgr doctor                    检查环境、适配器与各 Agent 账号状态

常用选项:
  --agent <id>                   指定 Agent（默认 antigravity；如 codex / claude-code / gemini-cli）
  --email <邮箱>                 保存账号时记录邮箱备注
  --note <备注>                  保存账号时记录计划或备注
  --force, -f                    Desktop 优雅退出超时时强制结束进程
  --no-restart                   切换后不自动重启应用
  --open                         即使切换前未运行，切换后也自动打开应用
  --no-notify                    关闭 macOS 系统通知弹窗
  --all                          usage 命令下同时列出未安装的 Agent
  --json, -j                     输出结构化 JSON`);
}

function resolveAgyBinary(): string | null {
  const dirs = buildMacSearchPathDirs(os.homedir(), process.env.PATH);
  for (const dir of dirs) {
    const candidate = path.join(dir, "agy");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // continue
    }
  }
  return null;
}

function createRuntime() {
  const sagyDir = getSagyDir();
  const config = loadConfig(sagyDir);
  const keychain = new MacKeychainBackend();
  const desktop = new MacDesktopController(config.desktop);
  const switcherFor = (agentId: string) =>
    new AccountSwitcher({
      config,
      sagyDir,
      keychain,
      desktop,
      notify: sendMacNotification,
      agentId,
    });
  const adapterFor = (agentId: string): AgentAccountAdapter =>
    createAccountAdapter(agentId, { config, keychain, desktop });
  return { sagyDir, config, keychain, desktop, switcherFor, adapterFor };
}

function resolveAgentId(flags: Record<string, string | boolean>): string {
  const agentId = typeof flags.agent === "string" ? flags.agent.trim() : "antigravity";
  if (!hasBuiltinAccountAdapter(agentId)) {
    throw new Error(`未知 Agent "${agentId}"，暂不支持账号切换。`);
  }
  return agentId;
}

function parseBoolean(value: string | boolean | undefined): boolean {
  if (typeof value !== "string") return true;
  const text = value.trim().toLowerCase();
  if (["true", "1", "on", "yes"].includes(text)) return true;
  if (["false", "0", "off", "no"].includes(text)) return false;
  throw new Error(`无法解析布尔值 "${value}"，请使用 true 或 false。`);
}

async function run(): Promise<void> {
  const { command, positionals, flags } = parseArgs(process.argv.slice(2));
  if (flags.help || command === "help") {
    printHelp();
    return;
  }

  const runtime = createRuntime();
  const asJson = Boolean(flags.json);

  if (command === "") {
    const agentId = resolveAgentId(flags);
    const switcher = runtime.switcherFor(agentId);
    const state = getAgentProfiles(switcher.loadStore(), agentId);
    if (state.profiles.length >= 2) {
      await handleToggle(runtime, agentId, flags, asJson);
      return;
    }
    if (agentId === "antigravity") {
      console.log("尚未配置满 2 个 Antigravity 账号，按以下两步即可开启一键互切：\n");
      console.log("  1. 确保当前已登录账号 A，执行：");
      console.log('     sagy save personal --email "a@gmail.com"');
      console.log("  2. 添加并登录账号 B，执行：");
      console.log("     sagy add work --email \"b@gmail.com\"");
      console.log(
        "\n其他 Agent 可加 --agent <id>，例如：sagy save work --agent codex；sagy switch work --agent codex",
      );
    } else {
      console.log(
        `尚未为 ${agentId} 保存满 2 个账号。先保存当前登录：sagy save <别名> --agent ${agentId}`,
      );
    }
    return;
  }

  switch (command) {
    case "toggle": {
      const agentId = resolveAgentId(flags);
      await handleToggle(runtime, agentId, flags, asJson);
      return;
    }

    case "switch":
    case "use": {
      const agentId = resolveAgentId(flags);
      let target = flags.best ? "best" : positionals[0];
      if (!target) {
        throw new Error("请指定目标账号别名，例如: amgr switch work、amgr switch - 或 amgr switch best");
      }
      if (target === "best" || target === "smart") {
        const scanEnv = createDefaultScanEnv(runtime.config, {
          sagyDir: runtime.sagyDir,
          checkLiveCliAuth: false,
          checkLiveQuota: true,
        });
        const dashboard = scanAllAgents(scanEnv);
        const report = dashboard.agents.find((a) => a.id === agentId);
        const best = report ? findBestSwitchTarget(report) : null;
        if (!best) {
          throw new Error(
            `${agentId} 当前没有可对比实测额度的其他账号，请改用 \`amgr toggle --agent ${agentId}\` 轮切。`,
          );
        }
        target = best.alias;
      }
      const res = await runtime.switcherFor(agentId).switchTo({
        targetAlias: target,
        forceQuit: Boolean(flags.force),
        noRestart: Boolean(flags["no-restart"]),
        alwaysOpenDesktop: Boolean(flags.open),
        noNotify: Boolean(flags["no-notify"]),
      });
      if (asJson) {
        console.log(JSON.stringify(res, null, 2));
      } else {
        const emailPart = res.profile.email ? ` (${res.profile.email})` : "";
        console.log(
          `✔ 已切换账号 [${agentId}]: ${res.fromAlias ?? "未记录"} -> ${res.toAlias}${emailPart}`,
        );
        if (res.syncedBackPrevious) {
          console.log(`  · 已自动回写上一个账号 (${res.fromAlias}) 的最新凭证`);
        }
        if (res.desktopRestarted) {
          console.log("  · 已重启应用客户端");
        }
        console.log("  · 如终端内已有正在运行的会话，请重新启动以加载新账号");
      }
      return;
    }

    case "save": {
      const agentId = resolveAgentId(flags);
      const alias = positionals[0];
      if (!alias) {
        throw new Error(
          `请提供账号别名，例如: sagy save personal --agent ${agentId} --email me@gmail.com`,
        );
      }
      const meta = runtime.switcherFor(agentId).saveCurrentAccount({
        alias,
        email: typeof flags.email === "string" ? flags.email : undefined,
        note: typeof flags.note === "string" ? flags.note : undefined,
      });
      if (asJson) {
        console.log(JSON.stringify(meta, null, 2));
      } else {
        console.log(
          `✔ 已将当前 [${agentId}] 账号保存为 "${meta.alias}"${meta.email ? ` (${meta.email})` : ""}（凭证已存入 macOS Keychain）`,
        );
      }
      return;
    }

    case "add": {
      const agentId = resolveAgentId(flags);
      const alias = positionals[0];
      if (!alias) {
        throw new Error(`请提供新账号别名，例如: sagy add work --agent ${agentId}`);
      }
      validateAlias(alias);

      const switcher = runtime.switcherFor(agentId);
      const adapter = runtime.adapterFor(agentId);
      const loginSpec = adapter.login;
      if (!loginSpec?.login || loginSpec.login.length === 0) {
        const hint = loginSpec?.hint ? `（客户端登录命令参考: ${loginSpec.hint}）` : "";
        throw new Error(
          `${adapter.displayName} 暂不支持自动注销/登录${hint}。请先在客户端登录新账号，再执行 "sagy save ${alias} --agent ${agentId}"。`,
        );
      }

      const state = getAgentProfiles(switcher.loadStore(), agentId);
      if (!asJson && state.profiles.length === 0) {
        console.log(`提示：建议先用 \`sagy save <当前账号别名> --agent ${agentId}\` 保存当前账号。`);
      }

      if (!asJson) console.log(`1/3 正在退出 ${adapter.displayName} 客户端（如果正在运行）...`);
      const quitRes = await adapter.quit({ force: Boolean(flags.force) });
      if (quitRes.wasRunning && !quitRes.exited) {
        throw new Error(`${adapter.displayName} 未能退出，请先手动关闭后重试。`);
      }

      const homeDir = os.homedir();
      if (!asJson) {
        console.log(`2/3 正在执行注销与登录命令，请按提示完成新账号登录...`);
      }
      const stdioMode = asJson ? (["ignore", "pipe", "pipe"] as const) : ("inherit" as const);
      if (loginSpec.logout && loginSpec.logout.length > 0) {
        let logoutCmd = resolveLoginCommand(loginSpec.logout, homeDir);
        if (agentId === "antigravity") {
          const agyBin = resolveAgyBinary();
          if (!agyBin) {
            throw new Error("未在本机找到 agy CLI，请确认已安装 Antigravity CLI 后重试。");
          }
          logoutCmd = [agyBin, ...loginSpec.logout.slice(1)];
        }
        spawnSync(logoutCmd[0], logoutCmd.slice(1), {
          stdio: stdioMode,
          encoding: "utf8",
          timeout: 60_000,
        });
      }
      let loginCmd = resolveLoginCommand(loginSpec.login, homeDir);
      if (agentId === "antigravity") {
        const agyBin = resolveAgyBinary();
        if (!agyBin) {
          throw new Error("未在本机找到 agy CLI，请确认已安装 Antigravity CLI 后重试。");
        }
        loginCmd = [agyBin, ...loginSpec.login.slice(1)];
      }
      const pathDirs = buildMacSearchPathDirs(homeDir, process.env.PATH);
      if (!fs.existsSync(loginCmd[0]) && !loginCmd[0].includes("/")) {
        const found = pathDirs
          .map((dir) => path.join(dir, loginCmd[0]))
          .find((candidate) => {
            try {
              fs.accessSync(candidate, fs.constants.X_OK);
              return true;
            } catch {
              return false;
            }
          });
        if (found) loginCmd = [found, ...loginCmd.slice(1)];
      }
      const loginRes = spawnSync(loginCmd[0], loginCmd.slice(1), {
        stdio: stdioMode,
        encoding: "utf8",
        timeout: 5 * 60 * 1000,
      });
      if (loginRes.error) {
        throw new Error(`无法启动登录命令: ${loginRes.error.message}`);
      }
      if (loginRes.status !== 0) {
        const detail =
          typeof loginRes.stderr === "string" && loginRes.stderr.trim()
            ? `: ${loginRes.stderr.trim().slice(0, 160)}`
            : "";
        throw new Error(`登录命令未成功完成 (exit ${loginRes.status})${detail}`);
      }

      if (!asJson) console.log(`3/3 正在保存新账号 "${alias}" 快照...`);
      const meta = switcher.saveCurrentAccount({
        alias,
        email: typeof flags.email === "string" ? flags.email : undefined,
        note: typeof flags.note === "string" ? flags.note : undefined,
      });

      if (!flags["no-restart"] && quitRes.wasRunning && adapter.autoRestart) {
        adapter.launch();
      }
      if (!flags["no-notify"] && runtime.config.notifications) {
        sendMacNotification(
          `Agent Manager · 新账号添加成功`,
          `已保存 "${meta.alias}"（${agentId}）`,
        );
      }
      if (asJson) {
        console.log(JSON.stringify(meta, null, 2));
      } else {
        console.log(`✔ 新账号 "${meta.alias}" 添加成功！现在可以一键切换。`);
      }
      return;
    }

    case "edit": {
      const agentId = resolveAgentId(flags);
      const alias = positionals[0];
      if (!alias) {
        throw new Error(`请指定要编辑的账号别名，例如: sagy edit work --agent ${agentId} --note Team`);
      }
      const meta = runtime.switcherFor(agentId).updateProfile(alias, {
        email: typeof flags.email === "string" ? flags.email : undefined,
        note: typeof flags.note === "string" ? flags.note : undefined,
      });
      if (asJson) {
        console.log(JSON.stringify(meta, null, 2));
      } else {
        console.log(`✔ 已更新账号 "${alias}" 的备注信息`);
      }
      return;
    }

    case "list":
    case "ls":
    case "status": {
      const agentId = resolveAgentId(flags);
      const switcher = runtime.switcherFor(agentId);
      const store = switcher.loadStore();
      const state = getAgentProfiles(store, agentId);
      const active = switcher.detectActiveAlias();
      const desktopRunning =
        agentId === "antigravity" ? runtime.desktop.isRunning() : false;
      const adapterSpec = getBuiltinAccountSpec(agentId);
      const payload = {
        agentId,
        displayName: adapterSpec?.displayName ?? agentId,
        activeAlias: active,
        previousAlias: state.previousAlias,
        desktopAppName:
          agentId === "antigravity" ? runtime.config.desktop.appName : adapterSpec?.app?.appName ?? "",
        desktopRunning,
        profiles: state.profiles,
      };
      if (asJson) {
        console.log(JSON.stringify(payload, null, 2));
        return;
      }
      if (agentId === "antigravity") {
        console.log(
          `Antigravity Desktop (${runtime.config.desktop.appName}): ${desktopRunning ? "运行中" : "未运行"}`,
        );
      } else {
        console.log(`Agent: ${adapterSpec?.displayName ?? agentId} (${agentId})`);
      }
      if (state.profiles.length === 0) {
        console.log(`尚未保存任何账号。请先运行: sagy save <别名> --agent ${agentId}`);
        return;
      }
      console.log(`\n[${agentId}] 已保存账号:`);
      for (const p of state.profiles) {
        const mark = p.alias === active ? "●" : "○";
        const email = p.email ? ` <${p.email}>` : "";
        const note = p.note ? ` [${p.note}]` : "";
        console.log(`  ${mark} ${p.alias}${email}${note}`);
      }
      return;
    }

    case "usage":
    case "agents": {
      const scanEnv = createDefaultScanEnv(runtime.config, {
        sagyDir: runtime.sagyDir,
        checkLiveCliAuth: !flags["no-auth-check"],
        checkLiveQuota: !flags["no-live-quota"],
        forceRefreshQuota: Boolean(flags.refresh),
      });
      const dashboard = scanAllAgents(scanEnv);
      if (flags["notify-alerts"] && runtime.config.quotaAlertsEnabled !== false) {
        const evalRes = evaluateQuotaAlerts(dashboard.agents, runtime.config, runtime.sagyDir, {
          persist: true,
          nowMs: scanEnv.nowMs,
        });
        dashboard.hasLowQuota = evalRes.hasLowQuota;
        dashboard.alertsSnoozedUntil = evalRes.snoozedUntil;
        dashboard.alerts = evalRes.alerts;
        if (runtime.config.notifications && !evalRes.snoozedUntil) {
          for (const alert of evalRes.newAlerts) {
            sendMacNotification(alert.title, alert.message);
          }
        }
      }
      const exportFmt =
        typeof flags.export === "string"
          ? flags.export.toLowerCase()
          : typeof flags.format === "string"
            ? flags.format.toLowerCase()
            : "";
      if (exportFmt === "csv") {
        console.log(renderUsageCsv(dashboard, Boolean(flags.all)));
        return;
      }
      if (asJson || exportFmt === "json") {
        console.log(JSON.stringify(dashboard, null, 2));
        return;
      }
      console.log(renderUsageDashboard(dashboard, Boolean(flags.all)));
      return;
    }

    case "alerts": {
      const sub = positionals[0];
      if (sub === "snooze") {
        const raw = (positionals[1] ?? "60").trim().toLowerCase();
        if (raw === "off" || raw === "0" || raw === "none" || raw === "clear") {
          delete runtime.config.alertSnoozeUntil;
          saveConfig(runtime.config, runtime.sagyDir);
          if (asJson) {
            console.log(JSON.stringify({ snoozedUntil: null }, null, 2));
          } else {
            console.log("✔ 已取消低额度预警静音");
          }
          return;
        }
        const mins = Number(raw);
        if (!Number.isFinite(mins) || mins < 1 || mins > 7 * 24 * 60) {
          throw new Error("静音时长需为 1~10080 分钟，或使用 off 取消。");
        }
        const until = new Date(Date.now() + Math.round(mins) * 60_000).toISOString();
        runtime.config.alertSnoozeUntil = until;
        saveConfig(runtime.config, runtime.sagyDir);
        if (asJson) {
          console.log(JSON.stringify({ snoozedUntil: until }, null, 2));
        } else {
          console.log(`✔ 低额度通知已静音至 ${new Date(until).toLocaleString()}`);
        }
        return;
      }
      throw new Error(`未知 alerts 子命令 "${sub ?? ""}"。支持: snooze <分钟|off>`);
    }

    case "hook": {
      const target = positionals[0];
      const action = positionals[1] ?? "status";
      if (target !== "claude") {
        throw new Error(`未知 hook 目标 "${target ?? ""}"，目前支持: claude`);
      }
      let result;
      if (action === "status") {
        result = getClaudeHookStatus(runtime.sagyDir);
      } else if (action === "enable") {
        result = enableClaudeHook(runtime.sagyDir);
      } else if (action === "disable") {
        result = disableClaudeHook(runtime.sagyDir);
      } else {
        throw new Error(`未知 hook 操作 "${action}"，支持: status, enable, disable`);
      }
      if (asJson) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(
          `Claude Code statusLine Hook: ${result.enabled ? "已启用" : "未启用"} (${result.settingsPath})`,
        );
        if (result.currentCommand) {
          console.log(`  命令: ${result.currentCommand}`);
        }
      }
      return;
    }

    case "remove":
    case "rm": {
      const agentId = resolveAgentId(flags);
      const alias = positionals[0];
      if (!alias) {
        throw new Error(`请指定要删除的账号别名，例如: sagy remove work --agent ${agentId}`);
      }
      const removed = runtime.switcherFor(agentId).removeAccount(alias);
      if (!removed) {
        throw new Error(`未找到账号 "${alias}"`);
      }
      console.log(`✔ 已移除账号 "${alias}" (${agentId}) 及其 Keychain 快照`);
      return;
    }

    case "rollback": {
      const agentId = resolveAgentId(flags);
      const ok = await runtime.switcherFor(agentId).rollback({
        forceQuit: Boolean(flags.force),
        noRestart: Boolean(flags["no-restart"]),
      });
      if (!ok) {
        throw new Error("没有可用的回滚快照（尚未执行过切换）");
      }
      console.log(`✔ 已回滚 ${agentId} 至上一次切换前的凭证状态`);
      return;
    }

    case "config": {
      const sub = positionals[0];
      const configPath = getConfigPath(runtime.sagyDir);
      if (sub === "get" || sub === "") {
        console.log(
          JSON.stringify(
            {
              config: runtime.config,
              configPath,
            },
            null,
            2,
          ),
        );
        return;
      }
      if (sub === "set") {
        const key = positionals[1];
        const value = positionals[2];
        if (!key) {
          throw new Error("用法: sagy config set <key> <value>");
        }
        switch (key) {
          case "notifications":
            runtime.config.notifications = parseBoolean(value);
            break;
          case "refresh-interval": {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 15 || n > 3600) {
              throw new Error("refresh-interval 需为 15~3600 之间的秒数。");
            }
            runtime.config.refreshIntervalSeconds = Math.round(n);
            break;
          }
          case "hidden-agents": {
            if (value === undefined || value === "" || value.toLowerCase() === "none") {
              runtime.config.hiddenAgentIds = [];
            } else {
              runtime.config.hiddenAgentIds = value
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean);
            }
            break;
          }
          case "agent-order": {
            if (value === undefined || value === "" || value.toLowerCase() === "none") {
              runtime.config.agentOrder = [];
            } else {
              runtime.config.agentOrder = value
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean);
            }
            break;
          }
          case "collapsed-agents": {
            if (value === undefined || value === "" || value.toLowerCase() === "none") {
              runtime.config.collapsedAgentIds = [];
            } else {
              runtime.config.collapsedAgentIds = value
                .split(",")
                .map((item) => item.trim())
                .filter(Boolean);
            }
            break;
          }
          case "quota-alerts":
            runtime.config.quotaAlertsEnabled = parseBoolean(value);
            break;
          case "low-quota-alert": {
            const n = Number(value);
            if (!Number.isFinite(n) || n < 5 || n > 80) {
              throw new Error("low-quota-alert 需为 5~80 之间的整数百分比。");
            }
            runtime.config.lowQuotaAlertPercent = Math.round(n);
            break;
          }
          case "alert-snooze":
          case "alert-snooze-until": {
            const raw = (value ?? "").trim().toLowerCase();
            if (!raw || raw === "off" || raw === "none" || raw === "0") {
              delete runtime.config.alertSnoozeUntil;
            } else if (/^\d+$/.test(raw)) {
              const mins = Number(raw);
              if (mins < 1 || mins > 7 * 24 * 60) {
                throw new Error("alert-snooze 分钟数需在 1~10080 之间，或使用 off。");
              }
              runtime.config.alertSnoozeUntil = new Date(Date.now() + mins * 60_000).toISOString();
            } else {
              const parsed = Date.parse(value);
              if (!Number.isFinite(parsed)) {
                throw new Error("alert-snooze 需为分钟数、ISO 时间戳或 off。");
              }
              runtime.config.alertSnoozeUntil = new Date(parsed).toISOString();
            }
            break;
          }
          case "hotkey-toggle":
            runtime.config.hotkeys = {
              ...runtime.config.hotkeys,
              togglePanel: !value || value.toLowerCase() === "none" ? "" : value.trim().toLowerCase(),
            };
            break;
          case "hotkey-switch":
            runtime.config.hotkeys = {
              ...runtime.config.hotkeys,
              switchAntigravity:
                !value || value.toLowerCase() === "none" ? "" : value.trim().toLowerCase(),
            };
            break;
          default:
            throw new Error(
              `未知配置项 "${key}"。支持: notifications, refresh-interval, hidden-agents, agent-order, collapsed-agents, quota-alerts, low-quota-alert, alert-snooze, hotkey-toggle, hotkey-switch`,
            );
        }
        saveConfig(runtime.config, runtime.sagyDir);
        console.log(
          JSON.stringify({ config: runtime.config, configPath }, null, 2),
        );
        return;
      }
      throw new Error(`未知 config 子命令 "${sub ?? ""}"。支持: get, set`);
    }

    case "init": {
      const cfgPath = getConfigPath(runtime.sagyDir);
      if (fs.existsSync(cfgPath) && !flags.force) {
        console.log(`配置文件已存在: ${cfgPath}（如需覆盖请加 --force）`);
        return;
      }
      saveConfig(createDefaultConfig(), runtime.sagyDir);
      console.log(`✔ 已生成默认配置文件: ${cfgPath}`);
      return;
    }

    case "doctor": {
      const cfgPath = getConfigPath(runtime.sagyDir);
      console.log("Agent Manager 环境诊断:\n");
      console.log(`  配置目录:   ${runtime.sagyDir}`);
      console.log(`  配置文件:   ${fs.existsSync(cfgPath) ? cfgPath : `${cfgPath} (使用内置默认配置)`}`);

      const agyPath = resolveAgyBinary();
      console.log(`  agy CLI:    ${agyPath ?? "未在本机 PATH / 常见目录中找到"}`);

      if (agyPath) {
        const authCheck = spawnSync(agyPath, ["login", "--status"], { timeout: 2500 });
        console.log(
          `  登录状态:   ${authCheck.status === 0 ? "已登录 (agy login --status = 0)" : "未登录或检查超时"}`,
        );
      }

      const appCandidates = [
        `/Applications/${runtime.config.desktop.appName}.app`,
        path.join(process.env.HOME ?? "", "Applications", `${runtime.config.desktop.appName}.app`),
      ];
      const foundApp = appCandidates.find((p) => fs.existsSync(p));
      console.log(
        `  Desktop:    ${foundApp ?? `未找到 ${runtime.config.desktop.appName}.app`} (${runtime.desktop.isRunning() ? "运行中" : "未运行"})`,
      );

      console.log("  Keychain 槽位检测:");
      for (const slot of runtime.config.keychainSlots) {
        try {
          const val = runtime.keychain.get(slot.service, slot.account);
          console.log(
            `    - [${slot.id}] service="${slot.service}", account="${slot.account}" -> ${val ? "已找到凭证" : "未找到"}`,
          );
        } catch (err) {
          console.log(
            `    - [${slot.id}] service="${slot.service}", account="${slot.account}" -> 读取异常 (${err instanceof Error ? err.message : String(err)})`,
          );
        }
      }

      const store = runtime.switcherFor("antigravity").loadStore();
      for (const [agentId, state] of Object.entries(store.agents)) {
        console.log(
          `  账号 [${agentId}]: ${state.profiles.length} 个 (${state.profiles.map((p) => p.alias).join(", ") || "无"})`,
        );
      }
      return;
    }

    default:
      throw new Error(`未知命令 "${command}"。请运行 \`agent-manager --help\` 查看可用命令。`);
  }
}

async function handleToggle(
  runtime: ReturnType<typeof createRuntime>,
  agentId: string,
  flags: Record<string, string | boolean>,
  asJson: boolean,
): Promise<void> {
  const res = await runtime.switcherFor(agentId).toggle({
    forceQuit: Boolean(flags.force),
    noRestart: Boolean(flags["no-restart"]),
    alwaysOpenDesktop: Boolean(flags.open),
    noNotify: Boolean(flags["no-notify"]),
  });
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
    return;
  }
  const emailPart = res.profile.email ? ` (${res.profile.email})` : "";
  console.log(`⚡ 一键切换成功 [${agentId}]: ${res.fromAlias ?? "未记录"} -> ${res.toAlias}${emailPart}`);
  if (res.desktopRestarted) {
    console.log("  · 已自动重启应用客户端");
  }
}

run().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  console.error(`✖ ${message}`);
  process.exitCode = 1;
});
