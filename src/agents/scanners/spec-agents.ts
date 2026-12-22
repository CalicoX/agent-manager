import fs from "node:fs";
import path from "node:path";
import type { AgentUsageReport, QuotaWindow } from "../../types.ts";
import { computeConfiguredReset } from "../reset-calc.ts";
import {
  extractEmailFromJsonFile,
  findExistingDir,
  findExecutable,
  findIdeExtension,
  findMacApp,
  type DiscoveredApp,
  type ScanEnvironment,
} from "./common.ts";

interface AgentSpec {
  id: string;
  name: string;
  category: AgentUsageReport["category"];
  cliNames?: string[];
  appPatterns?: string[];
  ideExtensionPrefixes?: string[];
  ghExtensionDir?: string;
  configDirs?: (homeDir: string) => string[];
  identityFiles?: (homeDir: string) => string[];
  defaultNote?: string;
}

export const AGENT_SPECS: AgentSpec[] = [
  // AI Coding IDEs & Hybrid CLIs
  {
    id: "cursor",
    name: "Cursor",
    category: "ide",
    cliNames: ["cursor", "cursor-agent"],
    appPatterns: ["Cursor.app", "Cursor*"],
    configDirs: (h) => [
      path.join(h, ".cursor"),
      path.join(h, "Library", "Application Support", "Cursor"),
    ],
    identityFiles: (h) => [
      path.join(h, ".cursor", "auth.json"),
      path.join(h, "Library", "Application Support", "Cursor", "User", "globalStorage", "storage.json"),
    ],
  },
  {
    id: "windsurf",
    name: "Windsurf",
    category: "ide",
    cliNames: ["windsurf"],
    appPatterns: ["Windsurf.app", "Windsurf*"],
    configDirs: (h) => [path.join(h, ".codeium", "windsurf")],
    identityFiles: (h) => [
      path.join(h, ".codeium", "windsurf", "user_settings.json"),
      path.join(h, "Library", "Application Support", "Windsurf", "User", "globalStorage", "storage.json"),
    ],
  },
  {
    id: "trae",
    name: "Trae",
    category: "ide",
    cliNames: ["trae"],
    appPatterns: ["Trae.app", "Trae CN.app", "Trae*"],
    configDirs: (h) => [path.join(h, "Library", "Application Support", "Trae")],
  },
  {
    id: "kiro",
    name: "Kiro",
    category: "ide",
    cliNames: ["kiro", "kiro-cli"],
    appPatterns: ["Kiro.app", "Kiro*"],
    configDirs: (h) => [path.join(h, ".kiro")],
  },
  {
    id: "qoder",
    name: "Qoder",
    category: "ide",
    cliNames: ["qoder", "qodercli"],
    appPatterns: ["Qoder.app", "Qoder*"],
  },
  {
    id: "codebuddy",
    name: "CodeBuddy",
    category: "hybrid",
    cliNames: ["codebuddy"],
    appPatterns: ["CodeBuddy.app", "CodeBuddy*"],
  },
  {
    id: "zed",
    name: "Zed",
    category: "ide",
    cliNames: ["zed"],
    appPatterns: ["Zed.app", "Zed Preview.app"],
    configDirs: (h) => [path.join(h, ".config", "zed")],
  },
  {
    id: "void",
    name: "Void",
    category: "ide",
    appPatterns: ["Void.app"],
  },
  {
    id: "pearai",
    name: "PearAI",
    category: "ide",
    appPatterns: ["PearAI.app"],
  },
  {
    id: "marscode",
    name: "MarsCode",
    category: "ide",
    appPatterns: ["MarsCode.app"],
  },

  // Terminal / Agent CLIs
  {
    id: "github-copilot",
    name: "GitHub Copilot",
    category: "hybrid",
    cliNames: ["copilot", "github-copilot-cli"],
    ghExtensionDir: "gh-copilot",
    ideExtensionPrefixes: ["github.copilot-"],
  },
  {
    id: "qwen-code",
    name: "Qwen Code",
    category: "cli",
    cliNames: ["qwen"],
    configDirs: (h) => [path.join(h, ".qwen")],
    identityFiles: (h) => [
      path.join(h, ".qwen", "oauth_creds.json"),
      path.join(h, ".qwen", "settings.json"),
    ],
  },
  {
    id: "kimi-cli",
    name: "Kimi CLI",
    category: "cli",
    cliNames: ["kimi"],
    configDirs: (h) => [path.join(h, ".kimi")],
    identityFiles: (h) => [
      path.join(h, ".kimi", "config.json"),
      path.join(h, ".kimi", "credentials.json"),
    ],
  },
  {
    id: "aider",
    name: "Aider",
    category: "cli",
    cliNames: ["aider"],
  },
  {
    id: "amp",
    name: "Amp",
    category: "cli",
    cliNames: ["amp"],
  },
  {
    id: "goose",
    name: "Goose",
    category: "hybrid",
    cliNames: ["goose"],
    appPatterns: ["Goose.app"],
  },
  {
    id: "amazon-q",
    name: "Amazon Q",
    category: "hybrid",
    cliNames: ["q"],
    appPatterns: ["Amazon Q.app"],
  },
  {
    id: "droid",
    name: "Factory Droid",
    category: "cli",
    cliNames: ["droid"],
  },
  {
    id: "auggie",
    name: "Augment",
    category: "hybrid",
    cliNames: ["auggie"],
    ideExtensionPrefixes: ["augment.vscode-augment-"],
  },
  {
    id: "cody",
    name: "Sourcegraph Cody",
    category: "hybrid",
    cliNames: ["cody"],
    ideExtensionPrefixes: ["sourcegraph.cody-ai-"],
  },
  {
    id: "crush",
    name: "Crush",
    category: "cli",
    cliNames: ["crush"],
  },
  {
    id: "iflow",
    name: "iFlow CLI",
    category: "cli",
    cliNames: ["iflow"],
  },
  {
    id: "openclaw",
    name: "OpenClaw",
    category: "hybrid",
    cliNames: ["openclaw", "clawdbot"],
    appPatterns: ["OpenClaw.app"],
  },
  {
    id: "grok",
    name: "Grok",
    category: "hybrid",
    cliNames: ["grok"],
    appPatterns: ["Grok Build.app", "Grok Bot.app", "Grok.app"],
    configDirs: (h) => [path.join(h, ".grok")],
  },
  {
    id: "command-code",
    name: "Command Code",
    category: "cli",
    cliNames: ["cmd", "command-code", "cmdc", "commandcode"],
    configDirs: (h) => [path.join(h, ".commandcode")],
  },

  // AI Desktop Apps & Local Agent Runtimes
  {
    id: "cherry-studio",
    name: "Cherry Studio",
    category: "desktop",
    appPatterns: ["Cherry Studio.app"],
  },
  {
    id: "chatbox",
    name: "Chatbox",
    category: "desktop",
    appPatterns: ["Chatbox.app"],
  },
  {
    id: "ollama",
    name: "Ollama",
    category: "hybrid",
    cliNames: ["ollama"],
    appPatterns: ["Ollama.app"],
  },
  {
    id: "lm-studio",
    name: "LM Studio",
    category: "hybrid",
    cliNames: ["lms"],
    appPatterns: ["LM Studio.app"],
  },
  {
    id: "jan",
    name: "Jan",
    category: "desktop",
    appPatterns: ["Jan.app"],
  },
  {
    id: "warp",
    name: "Warp",
    category: "desktop",
    appPatterns: ["Warp.app"],
  },
  {
    id: "perplexity",
    name: "Perplexity",
    category: "desktop",
    appPatterns: ["Perplexity.app"],
  },

  // IDE Agent Extensions (only detected when extension folder actually exists)
  {
    id: "cline",
    name: "Cline",
    category: "ide",
    cliNames: ["cline"],
    ideExtensionPrefixes: ["saoudrizwan.claude-dev-"],
  },
  {
    id: "roo-code",
    name: "Roo Code",
    category: "ide",
    cliNames: ["roo"],
    ideExtensionPrefixes: ["rooveterinaryinc.roo-cline-"],
  },
  {
    id: "kilo-code",
    name: "Kilo Code",
    category: "ide",
    ideExtensionPrefixes: ["kilocode.kilo-code-"],
  },
  {
    id: "continue",
    name: "Continue",
    category: "ide",
    cliNames: ["cn"],
    ideExtensionPrefixes: ["continue.continue-"],
  },
  {
    id: "lingma",
    name: "通义灵码 (Lingma)",
    category: "ide",
    ideExtensionPrefixes: ["alibaba-cloud.tongyi-lingma-"],
  },
];

export function collectSpecAgent(
  spec: AgentSpec,
  env: ScanEnvironment,
  apps: DiscoveredApp[],
): AgentUsageReport {
  const cliPath = spec.cliNames ? findExecutable(spec.cliNames, env.pathDirs) : undefined;
  const appPath = spec.appPatterns ? findMacApp(spec.appPatterns, apps) : undefined;

  let extensionPath = spec.ideExtensionPrefixes
    ? findIdeExtension(env.homeDir, spec.ideExtensionPrefixes)
    : undefined;

  if (!extensionPath && spec.ghExtensionDir) {
    const ghExt = path.join(env.homeDir, ".local", "share", "gh", "extensions", spec.ghExtensionDir);
    if (fs.existsSync(ghExt)) {
      extensionPath = ghExt;
    }
  }

  const configDir = spec.configDirs ? findExistingDir(spec.configDirs(env.homeDir)) : undefined;

  // CRITICAL: Only mark installed if an actual CLI executable, Desktop .app, or IDE extension exists!
  const installed = Boolean(cliPath || appPath || extensionPath);

  const windows: QuotaWindow[] = [];
  const notes: string[] = [];
  let accountLabel: string | undefined;
  let authStatus: AgentUsageReport["authStatus"] = undefined;
  let lastActivityAt: string | undefined;

  if (installed) {
    const rule = env.config.agentResets[spec.id];
    if (rule) {
      const win = computeConfiguredReset(rule, env.nowMs);
      if (win) windows.push(win);
    } else if (spec.defaultNote) {
      notes.push(spec.defaultNote);
    }
    if (spec.identityFiles) {
      for (const idFile of spec.identityFiles(env.homeDir)) {
        const email = extractEmailFromJsonFile(idFile);
        if (email) {
          accountLabel = email;
          authStatus = "authenticated";
          break;
        }
      }
    }
    if (configDir) {
      try {
        const st = fs.statSync(configDir);
        if (st.mtimeMs > 0 && st.mtimeMs <= env.nowMs + 60_000) {
          lastActivityAt = new Date(st.mtimeMs).toISOString();
        }
      } catch {
        // ignore stat errors
      }
    }
  }

  return {
    id: spec.id,
    name: spec.name,
    category: spec.category,
    installed,
    surfaces: { cliPath, appPath, extensionPath, configDir },
    accountLabel,
    authStatus,
    usage: {},
    windows,
    lastActivityAt,
    notes,
  };
}

