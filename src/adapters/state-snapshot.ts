import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import type { DatabaseSync as DatabaseSyncType } from "node:sqlite";
import { expandHome } from "../config.ts";
import type { FileSnapshotEntry, SqliteKeySyncConfig, SqliteSnapshotEntry } from "../types.ts";

const require = createRequire(import.meta.url);
function loadDatabaseSync(): typeof DatabaseSyncType {
  const mod = require("node:sqlite") as { DatabaseSync: typeof DatabaseSyncType };
  return mod.DatabaseSync;
}

const SQL_IDENT_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;

function assertSqlIdentifier(name: string, kind: string): void {
  if (!SQL_IDENT_PATTERN.test(name)) {
    throw new Error(`不合法的 SQLite ${kind} 名称: ${name}`);
  }
}

export function resolveSnapshotPath(rawPath: string, homeDir?: string): string {
  const home = homeDir ?? process.env.HOME ?? "";
  return expandHome(rawPath, home || undefined);
}

export function captureFileEntries(paths: string[], homeDir?: string): FileSnapshotEntry[] {
  const entries: FileSnapshotEntry[] = [];
  for (const rawPath of paths) {
    const fullPath = resolveSnapshotPath(rawPath, homeDir);
    if (fs.existsSync(fullPath)) {
      const stat = fs.statSync(fullPath);
      const contentBase64 = fs.readFileSync(fullPath).toString("base64");
      const entry: FileSnapshotEntry = { path: rawPath, exists: true, contentBase64 };
      if (stat.isFile()) entry.mode = stat.mode & 0o777;
      entries.push(entry);
    } else {
      entries.push({ path: rawPath, exists: false, contentBase64: null });
    }
  }
  return entries;
}

export function restoreFileEntries(entries: FileSnapshotEntry[], homeDir?: string): void {
  for (const entry of entries) {
    const fullPath = resolveSnapshotPath(entry.path, homeDir);
    if (!entry.exists || entry.contentBase64 === null) {
      if (fs.existsSync(fullPath)) {
        fs.rmSync(fullPath);
      }
      continue;
    }
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    const tmpPath = `${fullPath}.sagy.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpPath, Buffer.from(entry.contentBase64, "base64"));
    if (typeof entry.mode === "number") {
      fs.chmodSync(tmpPath, entry.mode);
    }
    fs.renameSync(tmpPath, fullPath);
  }
}

export function captureSqliteEntries(
  items: SqliteKeySyncConfig[],
  homeDir?: string,
): SqliteSnapshotEntry[] {
  const sqlite: SqliteSnapshotEntry[] = [];
  for (const item of items) {
    assertSqlIdentifier(item.table, "table");
    assertSqlIdentifier(item.keyColumn, "keyColumn");
    assertSqlIdentifier(item.valueColumn, "valueColumn");

    const fullDbPath = resolveSnapshotPath(item.dbPath, homeDir);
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
  return sqlite;
}

export function restoreSqliteEntries(entries: SqliteSnapshotEntry[], homeDir?: string): void {
  const byDb = new Map<string, SqliteSnapshotEntry[]>();
  for (const entry of entries) {
    const list = byDb.get(entry.dbPath) ?? [];
    list.push(entry);
    byDb.set(entry.dbPath, list);
  }

  for (const [rawDbPath, dbEntries] of byDb) {
    const fullDbPath = resolveSnapshotPath(rawDbPath, homeDir);
    if (!fs.existsSync(fullDbPath)) {
      continue;
    }
    const DatabaseSync = loadDatabaseSync();
    const db = new DatabaseSync(fullDbPath);
    try {
      db.exec("BEGIN IMMEDIATE");
      for (const entry of dbEntries) {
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
        // ignore
      }
      throw error;
    } finally {
      db.close();
    }
  }
}
