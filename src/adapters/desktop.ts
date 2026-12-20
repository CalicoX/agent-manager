import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { expandHome } from "../config.ts";
import type { DesktopConfig, FileSnapshotEntry, SqliteSnapshotEntry } from "../types.ts";

const require = createRequire(import.meta.url);
function loadDatabaseSync(): typeof DatabaseSyncType {
  const mod = require("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };
  return mod.DatabaseSync;
}

export interface DesktopController {
  isRunning(): boolean;
  quit(options?: { force?: boolean }): Promise<{ wasRunning: boolean; exited: boolean }>;
  launch(): void;
  captureState(): { files: FileSnapshotEntry[]; sqlite: SqliteSnapshotEntry[] };
  restoreState(files: FileSnapshotEntry[], sqlite: SqliteSnapshotEntry[]): void;
}

const SQL_IDENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertSqlIdentifier(name: string, kind: string): void {
  if (!SQL_IDENT_PATTERN.test(name)) {
    throw new Error(`不合法的 SQLite ${kind} 名称: ${name}`);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class MacDesktopController implements DesktopController {
  private readonly config: DesktopConfig;
  private readonly homeDir: string;

  constructor(config: DesktopConfig, homeDir?: string) {
    this.config = config;
    this.homeDir = homeDir ?? process.env.HOME ?? "";
  }

  isRunning(): boolean {
    for (const proc of this.config.processNames) {
      const res = spawnSync("pgrep", ["-x", proc], { stdio: "ignore" });
      if (res.status === 0) {
        return true;
      }
    }
    return false;
  }

  async quit(options?: { force?: boolean }): Promise<{ wasRunning: boolean; exited: boolean }> {
    const wasRunning = this.isRunning();
    if (!wasRunning) {
      return { wasRunning: false, exited: true };
    }

    // Ask macOS application to quit gracefully via AppleScript.
    spawnSync(
      "osascript",
      [
        "-e",
        "on run argv",
        "-e",
        "tell application (item 1 of argv) to quit",
        "-e",
        "end run",
        this.config.appName,
      ],
      { stdio: "ignore" },
    );

    const deadline = Date.now() + this.config.quitTimeoutMs;
    while (Date.now() < deadline) {
      if (!this.isRunning()) {
        return { wasRunning: true, exited: true };
      }
      await sleep(250);
    }

    if (options?.force) {
      for (const proc of this.config.processNames) {
        spawnSync("pkill", ["-TERM", "-x", proc], { stdio: "ignore" });
      }
      const forceDeadline = Date.now() + 3000;
      while (Date.now() < forceDeadline) {
        if (!this.isRunning()) {
          return { wasRunning: true, exited: true };
        }
        await sleep(200);
      }
    }

    return { wasRunning: true, exited: !this.isRunning() };
  }

  launch(): void {
    execFileSync("open", ["-a", this.config.appName], { stdio: "ignore" });
  }

  captureState(): { files: FileSnapshotEntry[]; sqlite: SqliteSnapshotEntry[] } {
    const files: FileSnapshotEntry[] = [];
    for (const rawPath of this.config.syncFiles) {
      const fullPath = expandHome(rawPath, this.homeDir || undefined);
      if (fs.existsSync(fullPath)) {
        const contentBase64 = fs.readFileSync(fullPath).toString("base64");
        files.push({ path: rawPath, exists: true, contentBase64 });
      } else {
        files.push({ path: rawPath, exists: false, contentBase64: null });
      }
    }

    const sqlite: SqliteSnapshotEntry[] = [];
    for (const item of this.config.syncSqlite) {
      assertSqlIdentifier(item.table, "table");
      assertSqlIdentifier(item.keyColumn, "keyColumn");
      assertSqlIdentifier(item.valueColumn, "valueColumn");

      const fullDbPath = expandHome(item.dbPath, this.homeDir || undefined);
      if (!fs.existsSync(fullDbPath)) {
        for (const key of item.keys) {
          sqlite.push({
            dbPath: item.dbPath,
            table: item.table,
            keyColumn: item.keyColumn,
            valueColumn: item.valueColumn,
            key,
            exists: false,
            value: null,
          });
        }
        continue;
      }

      const DatabaseSync = loadDatabaseSync();
      const db = new DatabaseSync(fullDbPath, { readOnly: true });
      try {
        const stmt = db.prepare(
          `SELECT "${item.valueColumn}" AS val FROM "${item.table}" WHERE "${item.keyColumn}" = ?`,
        );
        for (const key of item.keys) {
          const row = stmt.get(key) as { val?: string | null } | undefined;
          if (row === undefined) {
            sqlite.push({
              dbPath: item.dbPath,
              table: item.table,
              keyColumn: item.keyColumn,
              valueColumn: item.valueColumn,
              key,
              exists: false,
              value: null,
            });
          } else {
            sqlite.push({
              dbPath: item.dbPath,
              table: item.table,
              keyColumn: item.keyColumn,
              valueColumn: item.valueColumn,
              key,
              exists: true,
              value: row.val === null || row.val === undefined ? null : String(row.val),
            });
          }
        }
      } finally {
        db.close();
      }
    }

    return { files, sqlite };
  }

  restoreState(files: FileSnapshotEntry[], sqlite: SqliteSnapshotEntry[]): void {
    for (const entry of files) {
      const fullPath = expandHome(entry.path, this.homeDir || undefined);
      if (!entry.exists || entry.contentBase64 === null) {
        if (fs.existsSync(fullPath)) {
          fs.rmSync(fullPath);
        }
        continue;
      }
      fs.mkdirSync(path.dirname(fullPath), { recursive: true });
      const tmpPath = `${fullPath}.sagy.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmpPath, Buffer.from(entry.contentBase64, "base64"));
      fs.renameSync(tmpPath, fullPath);
    }

    // Group SQLite entries by dbPath so each DB updates in a single transaction.
    const byDb = new Map<string, SqliteSnapshotEntry[]>();
    for (const entry of sqlite) {
      const list = byDb.get(entry.dbPath) ?? [];
      list.push(entry);
      byDb.set(entry.dbPath, list);
    }

    for (const [rawDbPath, entries] of byDb) {
      const fullDbPath = expandHome(rawDbPath, this.homeDir || undefined);
      if (!fs.existsSync(fullDbPath)) {
        continue;
      }
      const DatabaseSync = loadDatabaseSync();
      const db = new DatabaseSync(fullDbPath);
      try {
        db.exec("BEGIN IMMEDIATE");
        for (const entry of entries) {
          assertSqlIdentifier(entry.table, "table");
          assertSqlIdentifier(entry.keyColumn, "keyColumn");
          assertSqlIdentifier(entry.valueColumn, "valueColumn");
          if (!entry.exists) {
            db.prepare(`DELETE FROM "${entry.table}" WHERE "${entry.keyColumn}" = ?`).run(
              entry.key,
            );
          } else {
            db.prepare(
              `INSERT OR REPLACE INTO "${entry.table}" ("${entry.keyColumn}", "${entry.valueColumn}") VALUES (?, ?)`,
            ).run(entry.key, entry.value);
          }
        }
        db.exec("COMMIT");
      } catch (error) {
        try {
          db.exec("ROLLBACK");
        } catch {
          // ignore rollback error
        }
        throw error;
      } finally {
        db.close();
      }
    }
  }
}
