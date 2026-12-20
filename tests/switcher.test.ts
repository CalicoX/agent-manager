import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { MacDesktopController, type DesktopController } from "../src/adapters/desktop.ts";
import {
  parseSecurityFindOutput,
  secretToUtf8,
  type KeychainBackend,
} from "../src/adapters/keychain.ts";
import { createDefaultConfig } from "../src/config.ts";
import { AccountSwitcher } from "../src/switcher.ts";
import type { EncodedSecret, FileSnapshotEntry, SqliteSnapshotEntry } from "../src/types.ts";

class InMemoryKeychain implements KeychainBackend {
  store = new Map<string, EncodedSecret>();
  failOnSet = false;

  private key(service: string, account: string): string {
    return `${service}\0${account}`;
  }

  get(service: string, account: string): EncodedSecret | null {
    return this.store.get(this.key(service, account)) ?? null;
  }

  set(service: string, account: string, secret: EncodedSecret): void {
    if (this.failOnSet && service === "gemini") {
      throw new Error("simulated keychain write error");
    }
    this.store.set(this.key(service, account), { ...secret });
  }

  delete(service: string, account: string): boolean {
    return this.store.delete(this.key(service, account));
  }
}

class MockDesktop implements DesktopController {
  running = true;
  launchedCount = 0;
  quitCount = 0;
  stateFile = "initial-state";

  isRunning(): boolean {
    return this.running;
  }

  async quit(): Promise<{ wasRunning: boolean; exited: boolean }> {
    const wasRunning = this.running;
    this.quitCount += 1;
    this.running = false;
    return { wasRunning, exited: true };
  }

  launch(): void {
    this.launchedCount += 1;
    this.running = true;
  }

  captureState(): { files: FileSnapshotEntry[]; sqlite: SqliteSnapshotEntry[] } {
    return {
      files: [
        {
          path: "mock://state",
          exists: true,
          contentBase64: Buffer.from(this.stateFile, "utf8").toString("base64"),
        },
      ],
      sqlite: [],
    };
  }

  restoreState(files: FileSnapshotEntry[]): void {
    if (files[0]?.contentBase64) {
      this.stateFile = Buffer.from(files[0].contentBase64, "base64").toString("utf8");
    }
  }
}

test("parseSecurityFindOutput handles quoted UTF-8 and 0x hex payloads", () => {
  const utf8 = parseSecurityFindOutput('keychain: "/Users/test/login.keychain-db"\npassword: "token-abc-123"\n');
  assert.deepEqual(utf8, { encoding: "utf8", value: "token-abc-123" });

  const hex = parseSecurityFindOutput('password: 0x68656c6c6f0a "hello\\012"\n');
  assert.deepEqual(hex, { encoding: "hex", value: "68656c6c6f0a" });
  assert.equal(secretToUtf8(hex!), "hello\n");
});

test("AccountSwitcher saves 2 accounts, toggles cleanly, writes back refreshed tokens, and rolls back", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-test-"));
  try {
    const config = createDefaultConfig();
    const keychain = new InMemoryKeychain();
    const desktop = new MockDesktop();
    const notifications: string[] = [];

    const switcher = new AccountSwitcher({
      config,
      sagyDir: tmpDir,
      keychain,
      desktop,
      notify: (title, msg) => notifications.push(`${title}: ${msg}`),
    });

    // Save Account A (personal)
    keychain.set("gemini", "antigravity-unified", { encoding: "utf8", value: "token-A-v1" });
    desktop.stateFile = "desktop-A";
    switcher.saveCurrentAccount({ alias: "personal", email: "a@example.com" });

    // Save Account B (work)
    keychain.set("gemini", "antigravity-unified", { encoding: "utf8", value: "token-B-v1" });
    desktop.stateFile = "desktop-B";
    switcher.saveCurrentAccount({ alias: "work", email: "b@example.com" });

    // Simulate OAuth refresh on Account B before switching back to Account A
    keychain.set("gemini", "antigravity-unified", { encoding: "utf8", value: "token-B-refreshed" });

    // Toggle: work -> personal
    const res1 = await switcher.toggle();
    assert.equal(res1.fromAlias, "work");
    assert.equal(res1.toAlias, "personal");
    assert.equal(res1.syncedBackPrevious, true);
    assert.equal(res1.desktopRestarted, true);
    assert.equal(secretToUtf8(keychain.get("gemini", "antigravity-unified")!), "token-A-v1");
    assert.equal(desktop.stateFile, "desktop-A");
    assert.equal(notifications.length, 1);

    // Toggle back: personal -> work (must receive the refreshed token-B-refreshed!)
    const res2 = await switcher.toggle();
    assert.equal(res2.fromAlias, "personal");
    assert.equal(res2.toAlias, "work");
    assert.equal(secretToUtf8(keychain.get("gemini", "antigravity-unified")!), "token-B-refreshed");
    assert.equal(desktop.stateFile, "desktop-B");

    // Rollback should restore personal
    const rolled = await switcher.rollback();
    assert.equal(rolled, true);
    assert.equal(secretToUtf8(keychain.get("gemini", "antigravity-unified")!), "token-A-v1");
    assert.equal(desktop.stateFile, "desktop-A");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("AccountSwitcher supports Antigravity legacy-only Keychain slot (gemini/antigravity)", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-legacy-"));
  try {
    const config = createDefaultConfig();
    const keychain = new InMemoryKeychain();
    const desktop = new MockDesktop();

    const switcher = new AccountSwitcher({
      config,
      sagyDir: tmpDir,
      keychain,
      desktop,
    });

    keychain.set("gemini", "antigravity", { encoding: "utf8", value: "legacy-token-A" });
    switcher.saveCurrentAccount({ alias: "acctA" });

    keychain.set("gemini", "antigravity", { encoding: "utf8", value: "legacy-token-B" });
    switcher.saveCurrentAccount({ alias: "acctB" });

    const res = await switcher.toggle();
    assert.equal(res.fromAlias, "acctB");
    assert.equal(res.toAlias, "acctA");
    assert.equal(keychain.get("gemini", "antigravity-unified"), null);
    assert.equal(secretToUtf8(keychain.get("gemini", "antigravity")!), "legacy-token-A");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MacDesktopController snapshots and restores SQLite keys atomically", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "sagy-sqlite-"));
  try {
    const dbPath = path.join(tmpDir, "state.vscdb");
    const db = new DatabaseSync(dbPath);
    db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value TEXT);');
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run("auth.token", "acct-A");
    db.prepare('INSERT INTO ItemTable (key, value) VALUES (?, ?)').run("unrelated.setting", "keep-me");
    db.close();

    const controller = new MacDesktopController({
      appName: "Antigravity",
      processNames: ["Antigravity"],
      quitTimeoutMs: 1000,
      autoRestart: false,
      syncFiles: [],
      syncSqlite: [
        {
          dbPath,
          table: "ItemTable",
          keyColumn: "key",
          valueColumn: "value",
          keys: ["auth.token"],
        },
      ],
    });

    const snapA = controller.captureState();
    assert.equal(snapA.sqlite.length, 1);
    assert.equal(snapA.sqlite[0].value, "acct-A");

    // Change DB to acct-B
    const db2 = new DatabaseSync(dbPath);
    db2.prepare('INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)').run("auth.token", "acct-B");
    db2.close();

    // Restore snapA -> auth.token returns to acct-A while unrelated.setting is untouched
    controller.restoreState(snapA.files, snapA.sqlite);
    const db3 = new DatabaseSync(dbPath, { readOnly: true });
    const authRow = db3.prepare('SELECT value FROM ItemTable WHERE key = ?').get("auth.token") as {
      value: string;
    };
    const otherRow = db3
      .prepare('SELECT value FROM ItemTable WHERE key = ?')
      .get("unrelated.setting") as { value: string };
    db3.close();

    assert.equal(authRow.value, "acct-A");
    assert.equal(otherRow.value, "keep-me");
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
