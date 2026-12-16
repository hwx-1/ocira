import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createPluginMigrationBackup, restorePluginMigrationBackup } from "./backup.js";
import { assertPrivatePaths } from "../testing/private-permissions.js";

let home: string;
let dbPath: string;

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-backup-"));
  dbPath = path.join(home, "agent-daemon.db");
  const db = new Database(dbPath);
  db.exec("CREATE TABLE plugins(id TEXT PRIMARY KEY, name TEXT); INSERT INTO plugins VALUES('old','Old');");
  db.close();
  const settingsPath = path.join(home, "settings.json");
  fs.writeFileSync(settingsPath, JSON.stringify({ approval: { policy: "always" } }));
  // 显式使用宽松权限，验证备份会收紧原设置文件而不只是收紧副本。
  fs.chmodSync(settingsPath, 0o644);
});

afterEach(() => fs.rmSync(home, { recursive: true, force: true }));

describe("插件迁移备份与回滚", () => {
  it("VACUUM INTO 保留旧数据，备份权限 0600，离线恢复数据库和设置并删除 WAL/SHM", () => {
    const settingsPath = path.join(home, "settings.json");
    const originalSettings = fs.readFileSync(settingsPath, "utf8");
    const backup = createPluginMigrationBackup({ dbPath, homeDir: home, now: () => 123 });
    expect(backup).toBeDefined();
    assertPrivatePaths(
      [backup!.databasePath, backup!.settingsPath!, backup!.manifestPath, settingsPath],
      [path.dirname(backup!.databasePath)]
    );

    const db = new Database(dbPath);
    db.exec("DROP TABLE plugins; CREATE TABLE new_table(id TEXT); INSERT INTO new_table VALUES('failed-migration');");
    db.close();
    fs.writeFileSync(`${dbPath}-wal`, "stale-wal");
    fs.writeFileSync(`${dbPath}-shm`, "stale-shm");
    fs.writeFileSync(settingsPath, JSON.stringify({ approval: { policy: "never" } }));
    fs.chmodSync(settingsPath, 0o644);

    for (const daemonRunning of [undefined, true]) {
      expect(() => restorePluginMigrationBackup({
        backupDatabasePath: backup!.databasePath,
        dbPath,
        homeDir: home,
        daemonRunning
      })).toThrow(/停止 Daemon/);
    }

    restorePluginMigrationBackup({
      backupDatabasePath: backup!.databasePath,
      dbPath,
      settingsBackupPath: backup!.settingsPath,
      homeDir: home,
      daemonRunning: false
    });
    expect(fs.existsSync(`${dbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${dbPath}-shm`)).toBe(false);
    expect(fs.readFileSync(settingsPath, "utf8")).toBe(originalSettings);

    const restored = new Database(dbPath, { readonly: true });
    expect(restored.prepare("SELECT name FROM plugins WHERE id='old'").get()).toEqual({ name: "Old" });
    expect(restored.prepare("SELECT name FROM sqlite_master WHERE name='new_table'").get()).toBeUndefined();
    restored.close();
    const rollbackCopies = fs.readdirSync(home).filter((name) => name.startsWith("agent-daemon.db.before-rollback-"));
    expect(rollbackCopies).toHaveLength(1);
    assertPrivatePaths([dbPath, settingsPath, path.join(home, rollbackCopies[0])]);
  });

  it("同一毫秒的第二次备份不会清理第一次的快照", () => {
    const options = { dbPath, homeDir: home, now: () => 1000 };
    const first = createPluginMigrationBackup(options)!;
    const data = fs.readFileSync(first.databasePath);
    expect(() => createPluginMigrationBackup(options)).toThrow();
    expect(fs.readFileSync(first.databasePath)).toEqual(data);
    expect(fs.existsSync(first.manifestPath)).toBe(true);
  });

  it("源库仍有已提交但未检查点的 WAL 时，VACUUM INTO 备份仍包含该记录", () => {
    const db = new Database(dbPath);
    try {
      db.pragma("journal_mode = WAL");
      db.exec("CREATE TABLE wal_probe(id TEXT PRIMARY KEY); INSERT INTO wal_probe VALUES('committed-in-wal');");
      const walPath = `${dbPath}-wal`;
      expect(fs.existsSync(walPath)).toBe(true);

      const backup = createPluginMigrationBackup({ dbPath, homeDir: home, now: () => 456 });
      const restored = new Database(backup!.databasePath, { readonly: true });
      try {
        expect(restored.prepare("SELECT id FROM wal_probe").all()).toEqual([{ id: "committed-in-wal" }]);
      } finally {
        restored.close();
      }
    } finally {
      db.close();
    }
  });
});
