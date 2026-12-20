import fs from "node:fs";
import os from "node:os";
import { MacDesktopController, type DesktopController } from "../adapters/desktop.ts";
import type { KeychainBackend } from "../adapters/keychain.ts";
import {
  captureFileEntries,
  captureSqliteEntries,
  restoreFileEntries,
  restoreSqliteEntries,
} from "../adapters/state-snapshot.ts";
import type {
  AccountSnapshot,
  EncodedSecret,
  KeychainSlotConfig,
  SagyConfig,
  SqliteKeySyncConfig,
} from "../types.ts";

export interface AgentLoginSpec {
  logout?: string[];
  login?: string[];
  hint?: string;
}

export interface AgentAppSpec {
  appName: string;
  processNames?: string[];
  autoRestart?: boolean;
}

export interface AgentAccountAdapterSpec {
  agentId: string;
  displayName: string;
  files?: string[];
  keychain?: KeychainSlotConfig[];
  sqlite?: SqliteKeySyncConfig[];
  app?: AgentAppSpec;
  login?: AgentLoginSpec;
}

export interface AgentAccountAdapter {
  agentId: string;
  displayName: string;
  autoRestart: boolean;
  login?: AgentLoginSpec;
  capture(): AccountSnapshot;
  apply(snapshot: AccountSnapshot): void;
  quit(options?: { force?: boolean }): Promise<{ wasRunning: boolean; exited: boolean }>;
  launch(): void;
  detectIdentity?(snapshot: AccountSnapshot): string | undefined;
}

export interface AdapterDeps {
  config: SagyConfig;
  keychain: KeychainBackend;
  homeDir?: string;
  desktop?: DesktopController;
}

function resolveUserPlaceholder(value: string): string {
  const user = process.env.USER || os.userInfo().username || "";
  return value.replaceAll("{{USER}}", user);
}

function decodeSnapshotJson(snapshot: AccountSnapshot): unknown[] {
  const parsed: unknown[] = [];
  for (const file of snapshot.files) {
    if (file.exists && file.contentBase64) {
      try {
        const text = Buffer.from(file.contentBase64, "base64").toString("utf8");
        parsed.push(JSON.parse(text));
      } catch {
        // not JSON
      }
    }
  }
  return parsed;
}

function findEmailInObject(value: unknown, depth = 0): string | undefined {
  if (depth > 4 || !value || typeof value !== "object") return undefined;
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findEmailInObject(item, depth + 1);
      if (found) return found;
    }
    return undefined;
  }
  const obj = value as Record<string, unknown>;
  for (const key of ["email", "account_email", "emailAddress", "email_address", "accountEmail"]) {
    const candidate = obj[key];
    if (typeof candidate === "string" && candidate.includes("@")) return candidate;
  }
  for (const key of ["id_token", "idToken", "access_token", "tokens"]) {
    const token = obj[key];
    if (typeof token === "string" && token.split(".").length >= 2) {
      try {
        const payload = JSON.parse(
          Buffer.from(token.split(".")[1], "base64url").toString("utf8"),
        ) as Record<string, unknown>;
        if (typeof payload.email === "string") return payload.email;
      } catch {
        // ignore
      }
    }
  }
  for (const child of Object.values(obj)) {
    const found = findEmailInObject(child, depth + 1);
    if (found) return found;
  }
  return undefined;
}

function detectIdentityFromSnapshot(snapshot: AccountSnapshot): string | undefined {
  for (const json of decodeSnapshotJson(snapshot)) {
    const found = findEmailInObject(json);
    if (found) return found;
  }
  return undefined;
}

function createNoopDesktop(): DesktopController {
  return {
    isRunning: () => false,
    quit: async () => ({ wasRunning: false, exited: true }),
    launch: () => undefined,
    captureState: () => ({ files: [], sqlite: [] }),
    restoreState: () => undefined,
  };
}

function createAdapterFromSpec(
  spec: AgentAccountAdapterSpec,
  deps: AdapterDeps,
): AgentAccountAdapter {
  const homeDir = deps.homeDir ?? os.homedir();
  const files = spec.files ?? [];
  const rawSlots = spec.keychain ?? [];
  const slots: KeychainSlotConfig[] = rawSlots.map((slot) => ({
    ...slot,
    account: resolveUserPlaceholder(slot.account),
  }));
  const sqlite = spec.sqlite ?? [];
  const appDesktop = spec.app
    ? new MacDesktopController(
        {
          appName: spec.app.appName,
          processNames: spec.app.processNames ?? [spec.app.appName],
          quitTimeoutMs: deps.config.desktop.quitTimeoutMs,
          autoRestart: spec.app.autoRestart ?? deps.config.desktop.autoRestart,
          syncFiles: [],
          syncSqlite: [],
        },
        homeDir,
      )
    : createNoopDesktop();

  return {
    agentId: spec.agentId,
    displayName: spec.displayName,
    autoRestart: spec.app?.autoRestart ?? deps.config.desktop.autoRestart,
    login: spec.login,
    capture(): AccountSnapshot {
      const slotSnapshot: Record<string, EncodedSecret | null> = {};
      let found = false;
      for (const slot of slots) {
        const value = deps.keychain.get(slot.service, slot.account);
        slotSnapshot[slot.id] = value;
        if (value !== null) found = true;
      }
      const fileEntries = captureFileEntries(files, homeDir);
      if (fileEntries.some((entry) => entry.exists)) found = true;
      const sqliteEntries = captureSqliteEntries(sqlite, homeDir);
      if (sqliteEntries.some((entry) => entry.exists)) found = true;

      if (!found) {
        throw new Error(
          `未找到 ${spec.displayName} 的当前登录凭证。请先在客户端登录该 Agent，再保存当前账号。`,
        );
      }

      return {
        version: 1,
        capturedAt: new Date().toISOString(),
        slots: slotSnapshot,
        files: fileEntries,
        sqlite: sqliteEntries,
      };
    },
    apply(snapshot: AccountSnapshot): void {
      for (const slot of slots) {
        const secret = snapshot.slots[slot.id] ?? null;
        if (secret === null) {
          deps.keychain.delete(slot.service, slot.account);
        } else {
          deps.keychain.set(slot.service, slot.account, secret);
        }
      }
      restoreFileEntries(snapshot.files ?? [], homeDir);
      restoreSqliteEntries(snapshot.sqlite ?? [], homeDir);
    },
    async quit(options?: { force?: boolean }): Promise<{ wasRunning: boolean; exited: boolean }> {
      return appDesktop.quit(options);
    },
    launch(): void {
      if (spec.app) appDesktop.launch();
    },
    detectIdentity: detectIdentityFromSnapshot,
  };
}

function createAntigravityAdapter(deps: AdapterDeps): AgentAccountAdapter {
  const config = deps.config;
  const desktop = deps.desktop ?? new MacDesktopController(config.desktop);
  const slots = config.keychainSlots;

  return {
    agentId: "antigravity",
    displayName: "Antigravity",
    autoRestart: config.desktop.autoRestart,
    login: { logout: ["agy", "logout"], login: ["agy", "login"] },
    capture(): AccountSnapshot {
      const slotSnapshot: Record<string, EncodedSecret | null> = {};
      let foundAny = false;
      for (const slot of slots) {
        const value = deps.keychain.get(slot.service, slot.account);
        slotSnapshot[slot.id] = value;
        if (value !== null) {
          foundAny = true;
        }
      }
      if (!foundAny) {
        const slotDesc = slots.map((slot) => `${slot.service}/${slot.account}`).join(", ");
        throw new Error(
          `未在 macOS Keychain 中找到活跃的 Antigravity 登录凭证 (${slotDesc})。请先运行 agy login 或检查 ~/.config/sagy/config.json 中的 keychainSlots 配置。`,
        );
      }
      const desktopState = desktop.captureState();
      return {
        version: 1,
        capturedAt: new Date().toISOString(),
        slots: slotSnapshot,
        files: desktopState.files,
        sqlite: desktopState.sqlite,
      };
    },
    apply(snapshot: AccountSnapshot): void {
      const hasAnySecret = slots.some((slot) => (snapshot.slots[slot.id] ?? null) !== null);
      if (!hasAnySecret) {
        throw new Error("目标快照缺少有效的 Antigravity Keychain 凭证");
      }
      for (const slot of slots) {
        const secret = snapshot.slots[slot.id] ?? null;
        if (secret === null) {
          deps.keychain.delete(slot.service, slot.account);
        } else {
          deps.keychain.set(slot.service, slot.account, secret);
        }
      }
      desktop.restoreState(snapshot.files ?? [], snapshot.sqlite ?? []);
    },
    quit(options?: { force?: boolean }): Promise<{ wasRunning: boolean; exited: boolean }> {
      return desktop.quit({ force: options?.force });
    },
    launch(): void {
      desktop.launch();
    },
    detectIdentity: detectIdentityFromSnapshot,
  };
}

function spec(
  agentId: string,
  displayName: string,
  files: string[],
  extra?: Partial<AgentAccountAdapterSpec>,
): AgentAccountAdapterSpec {
  return { agentId, displayName, files, ...extra };
}

export const BUILTIN_ACCOUNT_SPECS: Record<string, AgentAccountAdapterSpec> = {
  antigravity: spec("antigravity", "Antigravity", []),

  "claude-code": spec("claude-code", "Claude Code", ["~/.claude/.credentials.json"], {
    keychain: [
      { id: "claude-credentials", service: "Claude Code-credentials", account: "{{USER}}" },
    ],
  }),
  codex: spec("codex", "OpenAI Codex", ["~/.codex/auth.json"], {
    login: { logout: ["codex", "logout"], login: ["codex", "login"], hint: "codex login" },
  }),
  "gemini-cli": spec("gemini-cli", "Gemini CLI", [
    "~/.gemini/oauth_creds.json",
    "~/.gemini/google_accounts.json",
  ]),
  opencode: spec("opencode", "OpenCode", ["~/.local/share/opencode/auth.json"], {
    app: { appName: "OpenCode", processNames: ["OpenCode"] },
    login: {
      logout: ["opencode", "auth", "logout"],
      login: ["opencode", "auth", "login"],
      hint: "opencode auth login",
    },
  }),

  cursor: spec("cursor", "Cursor", [
    "~/.cursor/cli-config.json",
    "~/Library/Application Support/Cursor/User/globalStorage/storage.json",
  ]),
  windsurf: spec("windsurf", "Windsurf", ["~/.codeium/windsurf/User/globalStorage/storage.json"]),
  trae: spec("trae", "Trae", [
    "~/Library/Application Support/Trae/User/globalStorage/storage.json",
  ]),
  kiro: spec("kiro", "Kiro", ["~/.kiro/credentials.json"]),
  qoder: spec("qoder", "Qoder", ["~/.qoder/auth.json"]),
  codebuddy: spec("codebuddy", "CodeBuddy", ["~/.codebuddy/auth.json"]),
  zed: spec("zed", "Zed", ["~/.local/share/zed/credentials.json"]),
  void: spec("void", "Void", ["~/Library/Application Support/Void/credentials.json"]),
  pearai: spec("pearai", "PearAI", ["~/Library/Application Support/PearAI/credentials.json"]),
  marscode: spec("marscode", "MarsCode", ["~/Library/Application Support/MarsCode/credentials.json"]),

  "github-copilot": spec("github-copilot", "GitHub Copilot", ["~/.config/gh/hosts.yml"]),
  "qwen-code": spec("qwen-code", "Qwen Code", ["~/.qwen/oauth_creds.json"]),
  "kimi-cli": spec("kimi-cli", "Kimi CLI", ["~/.kimi/credentials.json"]),
  aider: spec("aider", "Aider", ["~/.aider.conf.yml"]),
  amp: spec("amp", "Amp", ["~/.amp/auth.json"]),
  goose: spec("goose", "Goose", ["~/.config/goose/config.yaml"]),
  "amazon-q": spec("amazon-q", "Amazon Q", ["~/.local/share/amazon-q/credentials.json"]),
  droid: spec("droid", "Factory Droid", [
    "~/.factory/auth.v2.file",
    "~/.factory/auth.v2.key",
    "~/.factory/auth.v2.loginkeychain",
  ]),
  auggie: spec("auggie", "Augment", ["~/.augment/session.json"]),
  cody: spec("cody", "Sourcegraph Cody", ["~/.sourcegraph/credentials.json"]),
  crush: spec("crush", "Crush", ["~/.local/share/crush/auth.json"]),
  iflow: spec("iflow", "iFlow CLI", ["~/.iflow/credentials.json"]),
  openclaw: spec("openclaw", "OpenClaw", ["~/.openclaw/credentials.json"]),

  "cherry-studio": spec("cherry-studio", "Cherry Studio", [
    "~/Library/Application Support/Cherry Studio/config.json",
  ]),
  chatbox: spec("chatbox", "Chatbox", [
    "~/Library/Application Support/Chatbox/config.json",
  ]),
  ollama: spec("ollama", "Ollama", ["~/.ollama/id_ed25519"]),
  "lm-studio": spec("lm-studio", "LM Studio", ["~/.lmstudio/auth.json"]),
  jan: spec("jan", "Jan", ["~/Library/Application Support/Jan/data/auth.json"]),
  warp: spec("warp", "Warp", [
    "~/Library/Application Support/dev.warp.Warp-Stable/auth.json",
  ]),
  perplexity: spec("perplexity", "Perplexity", [
    "~/Library/Application Support/Perplexity/auth.json",
  ]),

  cline: spec("cline", "Cline", [
    "~/Library/Application Support/Code/User/globalStorage/saoudrizwan.claude-dev/auth.json",
  ]),
  "roo-code": spec("roo-code", "Roo Code", [
    "~/Library/Application Support/Code/User/globalStorage/rooveterinaryinc.roo-cline/auth.json",
  ]),
  "kilo-code": spec("kilo-code", "Kilo Code", [
    "~/Library/Application Support/Code/User/globalStorage/kilocode.kilo-code/auth.json",
  ]),
  continue: spec("continue", "Continue", [
    "~/.continue/config.json",
    "~/.continue/.credentials.json",
  ]),
  lingma: spec("lingma", "通义灵码 (Lingma)", [
    "~/Library/Application Support/Code/User/globalStorage/alibaba-cloud.tongyi-lingma/auth.json",
  ]),

  grok: spec("grok", "Grok", ["~/.grok/auth.json"]),
  "command-code": spec("command-code", "Command Code", ["~/.commandcode/auth.json"]),
};

export function hasBuiltinAccountAdapter(agentId: string): boolean {
  return agentId === "antigravity" || Object.prototype.hasOwnProperty.call(BUILTIN_ACCOUNT_SPECS, agentId);
}

export function getBuiltinAccountSpec(agentId: string): AgentAccountAdapterSpec | undefined {
  return BUILTIN_ACCOUNT_SPECS[agentId];
}

export function createAccountAdapter(agentId: string, deps: AdapterDeps): AgentAccountAdapter {
  if (agentId === "antigravity") {
    return createAntigravityAdapter(deps);
  }
  const spec = BUILTIN_ACCOUNT_SPECS[agentId];
  if (!spec) {
    throw new Error(`未找到 Agent "${agentId}" 的凭证适配器。`);
  }
  return createAdapterFromSpec(spec, deps);
}

export function resolveLoginCommand(command: string[], homeDir?: string): string[] {
  if (command.length === 0) return command;
  const dirs = [
    ...(process.env.PATH ?? "").split(":").filter(Boolean),
    "/opt/homebrew/bin",
    "/usr/local/bin",
    ...(homeDir ? [`${homeDir}/.local/bin`] : []),
  ];
  for (const dir of dirs) {
    const candidate = `${dir}/${command[0]}`;
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return [candidate, ...command.slice(1)];
    } catch {
      // continue
    }
  }
  return command;
}
