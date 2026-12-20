import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import type { DesktopController } from "../src/adapters/desktop.ts";
import { KeychainVault, type KeychainBackend } from "../src/adapters/keychain.ts";
import { captureFileEntries, restoreFileEntries } from "../src/adapters/state-snapshot.ts";
import { createAccountAdapter, hasBuiltinAccountAdapter } from "../src/agents/account-adapters.ts";
import { scanAllAgents } from "../src/agents/scanner.ts";
import {
  createDefaultConfig,
  getAgentProfiles,
  loadProfiles,
  saveProfiles,
  getProfilesPath,
} from "../src/config.ts";
import { AccountSwitcher } from "../src/switcher.ts";
import type {
  AccountSnapshot,
  EncodedSecret,
  FileSnapshotEntry,
  SqliteSnapshotEntry,
} from "../src/types.ts";

class InMemoryKeychain implements KeychainBackend {
  store = new Map<string, EncodedSecret>();

  get(service: string, account: string): EncodedSecret | null {
    return this.store.get(`${service}\0${account}`) ?? null;
  }

  set(service: string, account: string, secret: EncodedSecret): void {
    this.store.set(`${service}\0${account}`, { ...secret });
  }

  delete(service: string, account: string): boolean {
    return this.store.delete(`${service}\0${account}`);
  }
}

function dummyDesktop(): DesktopController {
  return {
    isRunning: () => false,
    quit: async () => ({ wasRunning: false, exited: true }),
    launch: () => undefined,
    captureState: () => ({ files: [], sqlite: [] }),
    restoreState: () => undefined,
  };
}

test("profiles.json v1 migrates to per-agent v2 and round-trips", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-profiles-"));
  try {
    fs.writeFileSync(
      getProfilesPath(dir),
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

    const store = loadProfiles(dir);
    assert.equal(store.version, 2);
    const agy = getAgentProfiles(store, "antigravity");
    assert.equal(agy.activeAlias, "work");
    assert.equal(agy.previousAlias, "personal");
    assert.equal(agy.profiles.length, 2);

    saveProfiles(store, dir);
    const raw = JSON.parse(fs.readFileSync(getProfilesPath(dir), "utf8")) as {
      version: number;
      agents: Record<string, unknown>;
    };
    assert.equal(raw.version, 2);
    assert.ok(raw.agents.antigravity);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("file-based adapter supports N profiles, write-back, cycling and keeps agents isolated", async () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-codex-"));
  const sagyDir = path.join(fakeHome, ".config", "sagy");
  try {
    const config = createDefaultConfig();
    const keychain = new InMemoryKeychain();
    const authFile = path.join(fakeHome, ".codex", "auth.json");
    fs.mkdirSync(path.dirname(authFile), { recursive: true });

    const codexAdapter = createAccountAdapter("codex", {
      config,
      keychain,
      homeDir: fakeHome,
      desktop: dummyDesktop(),
    });
    const codexSwitcher = new AccountSwitcher({
      config,
      sagyDir,
      keychain,
      desktop: dummyDesktop(),
      agentId: "codex",
      adapter: codexAdapter,
    });

    fs.writeFileSync(authFile, "auth-A");
    codexSwitcher.saveCurrentAccount({ alias: "personal", email: "a@example.com" });
    fs.writeFileSync(authFile, "auth-B");
    codexSwitcher.saveCurrentAccount({ alias: "work" });
    fs.writeFileSync(authFile, "auth-C");
    codexSwitcher.saveCurrentAccount({ alias: "school" });

    assert.deepEqual(
      getAgentProfiles(codexSwitcher.loadStore(), "codex").profiles.map((p) => p.alias),
      ["personal", "work", "school"],
    );

    // Simulate refreshed credential C-2 on the active account
    fs.writeFileSync(authFile, "auth-C-2");
    const res = await codexSwitcher.toggle();
    assert.equal(res.fromAlias, "school");
    assert.equal(res.toAlias, "work");
    assert.equal(fs.readFileSync(authFile, "utf8"), "auth-B");
    assert.equal(res.syncedBackPrevious, true);

    // Switch back to the previous alias '-' should see the refreshed C-2 snapshot
    const res2 = await codexSwitcher.switchTo({ targetAlias: "-" });
    assert.equal(res2.toAlias, "school");
    assert.equal(fs.readFileSync(authFile, "utf8"), "auth-C-2");

    // Antigravity profile with the same alias must be stored independently
    keychain.set("gemini", "antigravity-unified", { encoding: "utf8", value: "token-A" });
    const agySwitcher = new AccountSwitcher({
      config,
      sagyDir,
      keychain,
      desktop: dummyDesktop(),
    });
    agySwitcher.saveCurrentAccount({ alias: "personal" });

    const store = loadProfiles(sagyDir);
    assert.deepEqual(
      getAgentProfiles(store, "codex").profiles.map((p) => p.alias),
      ["personal", "work", "school"],
    );
    assert.deepEqual(
      getAgentProfiles(store, "antigravity").profiles.map((p) => p.alias),
      ["personal"],
    );

    // Removing an Antigravity alias must not affect Codex's same-named profile
    assert.equal(agySwitcher.removeAccount("personal"), true);
    const storeAfter = loadProfiles(sagyDir);
    assert.deepEqual(
      getAgentProfiles(storeAfter, "codex").profiles.map((p) => p.alias),
      ["personal", "work", "school"],
    );
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("generic file capture restores contents, permissions and removes files absent in snapshot", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-files-"));
  try {
    const dir = path.join(fakeHome, ".test");
    const fileA = path.join(dir, "a.json");
    const fileB = path.join(dir, "b.json");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(fileA, "original");
    fs.chmodSync(fileA, 0o600);

    const entries = captureFileEntries(["~/.test/a.json", "~/.test/b.json"], fakeHome);
    assert.equal(entries.length, 2);
    assert.equal(entries[0].mode, 0o600);
    assert.equal(entries[1].exists, false);

    fs.writeFileSync(fileA, "mutated");
    fs.chmodSync(fileA, 0o644);
    fs.writeFileSync(fileB, "should-be-removed");

    restoreFileEntries(entries, fakeHome);
    assert.equal(fs.readFileSync(fileA, "utf8"), "original");
    assert.equal(fs.statSync(fileA).mode & 0o777, 0o600);
    assert.equal(fs.existsSync(fileB), false);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("every scanned agent id has a built-in credential adapter", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-registry-"));
  try {
    const dashboard = scanAllAgents({
      homeDir: fakeHome,
      sagyDir: path.join(fakeHome, ".config", "sagy"),
      config: createDefaultConfig(),
      nowMs: Date.now(),
      pathDirs: [path.join(fakeHome, "bin")],
      applicationsDirs: [path.join(fakeHome, "Applications")],
      checkLiveCliAuth: false,
      checkLiveQuota: false,
    });
    for (const agent of dashboard.agents) {
      assert.equal(hasBuiltinAccountAdapter(agent.id), true, `missing adapter: ${agent.id}`);
    }
    assert.ok(dashboard.agents.some((a) => a.id === "grok"));
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});

test("switcher auto-rolls back when applying target snapshot fails", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-fail-"));
  try {
    const config = createDefaultConfig();
    const keychain = new InMemoryKeychain();
    let current = "A";
    let failOn = "A";

    const adapter = {
      agentId: "fake",
      displayName: "Fake",
      autoRestart: false,
      capture(): AccountSnapshot {
        return {
          version: 1,
          capturedAt: new Date().toISOString(),
          slots: { state: { encoding: "utf8", value: current } },
          files: [],
          sqlite: [],
        };
      },
      apply(snapshot: AccountSnapshot): void {
        const next = snapshot.slots.state?.value ?? "";
        if (next === failOn) {
          throw new Error("simulated apply failure");
        }
        current = next;
      },
      async quit(): Promise<{ wasRunning: boolean; exited: boolean }> {
        return { wasRunning: false, exited: true };
      },
      launch(): void {},
    };

    const switcher = new AccountSwitcher({
      config,
      sagyDir: tmpDir,
      keychain,
      desktop: dummyDesktop(),
      agentId: "fake",
      adapter,
    });

    switcher.saveCurrentAccount({ alias: "a" });
    current = "B";
    switcher.saveCurrentAccount({ alias: "b" });

    await assert.rejects(() => switcher.switchTo({ targetAlias: "a" }), /已尝试自动回滚/);
    assert.equal(current, "B");
    assert.equal(getAgentProfiles(switcher.loadStore(), "fake").activeAlias, "b");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("config CLI get/set updates Sagy config and validates values", () => {
  const sagyDir = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-config-"));
  const repoDir = path.resolve(import.meta.dirname, "..");
  try {
    const runCli = (args: string[]) =>
      spawnSync(process.execPath, ["src/cli.ts", ...args], {
        cwd: repoDir,
        env: { ...process.env, SAGY_HOME: sagyDir },
        encoding: "utf8",
      });

    let res = runCli(["config", "set", "notifications", "false"]);
    assert.equal(res.status, 0, res.stderr);
    res = runCli(["config", "set", "refresh-interval", "120"]);
    assert.equal(res.status, 0, res.stderr);
    res = runCli(["config", "set", "hidden-agents", "codex,grok"]);
    assert.equal(res.status, 0, res.stderr);

    res = runCli(["config", "get", "--json"]);
    assert.equal(res.status, 0, res.stderr);
    const payload = JSON.parse(res.stdout) as {
      config: { notifications: boolean; refreshIntervalSeconds: number; hiddenAgentIds: string[] };
    };
    assert.equal(payload.config.notifications, false);
    assert.equal(payload.config.refreshIntervalSeconds, 120);
    assert.deepEqual(payload.config.hiddenAgentIds, ["codex", "grok"]);

    const saved = JSON.parse(fs.readFileSync(path.join(sagyDir, "config.json"), "utf8")) as {
      notifications: boolean;
      refreshIntervalSeconds: number;
      hiddenAgentIds: string[];
    };
    assert.equal(saved.refreshIntervalSeconds, 120);

    res = runCli(["config", "set", "refresh-interval", "5"]);
    assert.notEqual(res.status, 0);
  } finally {
    fs.rmSync(sagyDir, { recursive: true, force: true });
  }
});

test("KeychainVault chunks large snapshots and cleans stale chunks", () => {
  const keychain = new InMemoryKeychain();
  const vault = new KeychainVault(keychain, "sagy.profile", "grok");
  const bigPayload = "A".repeat(5000);
  const snapshot: AccountSnapshot = {
    version: 1,
    capturedAt: "2026-12-16T00:00:00Z",
    slots: { token: { encoding: "utf8", value: bigPayload } },
    files: [],
    sqlite: [],
  };
  vault.saveSnapshot("personal", snapshot);
  assert.ok(keychain.get("sagy.profile.grok.personal", "snapshot.1"));
  assert.deepEqual(vault.loadSnapshot("personal"), snapshot);

  const smallSnapshot: AccountSnapshot = {
    version: 1,
    capturedAt: "2026-12-16T00:00:01Z",
    slots: { token: { encoding: "utf8", value: "small" } },
    files: [],
    sqlite: [],
  };
  vault.saveSnapshot("personal", smallSnapshot);
  assert.equal(keychain.get("sagy.profile.grok.personal", "snapshot.1"), null);
  assert.deepEqual(vault.loadSnapshot("personal"), smallSnapshot);

  assert.equal(vault.deleteSnapshot("personal"), true);
  assert.equal(vault.loadSnapshot("personal"), null);
});

test("scanAllAgents detects Command Code CLI and exposes its profile adapter", () => {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-cmdcode-"));
  const fakeBin = path.join(fakeHome, "bin");
  try {
    fs.mkdirSync(fakeBin, { recursive: true });
    fs.writeFileSync(path.join(fakeBin, "cmd"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    const dashboard = scanAllAgents({
      homeDir: fakeHome,
      sagyDir: path.join(fakeHome, ".config", "sagy"),
      config: createDefaultConfig(),
      nowMs: Date.now(),
      pathDirs: [fakeBin],
      applicationsDirs: [path.join(fakeHome, "Applications")],
      checkLiveCliAuth: false,
      checkLiveQuota: false,
    });
    const cc = dashboard.agents.find((a) => a.id === "command-code");
    assert.ok(cc);
    assert.equal(cc.installed, true);
    assert.equal(hasBuiltinAccountAdapter("command-code"), true);
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
});
