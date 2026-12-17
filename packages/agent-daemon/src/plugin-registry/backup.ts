import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { startupStep } from "../system/startup-diagnostic.js";
import { restrictPrivatePath } from "../system/private-files.js";

const nodeRequire = createRequire(import.meta.url);

export interface PluginMigrationBackup {
  directory: string;
  databasePath: string;
  settingsPath?: string;
  manifestPath: string;
}

function escapeSqlString(value: string): string {
  return value.replaceAll("'", "''");
}

function secureCopy(source: string, destination: string): void {
  fs.copyFileSync(source, destination);
  restrictPrivatePath(destination);
}

/**
 * Bun 单文件编译产物（/$bunfs/）中无法加载 better-sqlite3 原生 addon，
 * 因此 Bun 运行时使用内置 bun:sqlite，Node/tsx 环境保持 better-sqlite3。
 */
function openBackupSourceDb(dbPath: string): { exec(sql: string): unknown; close(): void } {
  if (process.versions.bun) {
    const { Database: BunDatabase } = nodeRequire("bun:sqlite");
    return new BunDatabase(dbPath);
  }
  const BetterSqlite3 = nodeRequire("better-sqlite3");
  return new BetterSqlite3(dbPath, { readonly: false });
}

/**
 * 在新插件表首次创建前调用。VACUUM INTO 生成事务一致的 SQLite 快照，
 * 比直接复制 -wal 更可靠；调用方负责保证这是迁移前的旧 schema。
 */
export function createPluginMigrationBackup(options: {
  dbPath: string;
  homeDir: string;
  now?: () => number;
}): PluginMigrationBackup | undefined {
  if (options.dbPath === ":memory:" || options.dbPath.startsWith("file:")) return undefined;
  if (!startupStep("backup.snapshot", "fs", () => fs.statSync(options.dbPath, { throwIfNoEntry: false }))) return undefined;
  const stamp = new Date(options.now?.() ?? Date.now()).toISOString().replace(/[:.]/g, "-");
  const root = path.join(options.homeDir, "backups");
  const directory = path.join(root, `plugin-kernel-${stamp}`);
  // A collision or an untrusted backup root must never enter the cleanup path.
  const owned = startupStep("backup.directory_create", "fs", () => {
    fs.mkdirSync(root, { recursive: true, mode: 0o700 });
    if (!fs.lstatSync(root).isDirectory()) throw new Error("备份目录无效");
    fs.mkdirSync(directory, { mode: 0o700 });
    return fs.lstatSync(directory);
  });
  try {
    restrictPrivatePath(directory, "backup.directory");
    const databasePath = path.join(directory, "agent-daemon.db");
    startupStep("backup.snapshot", "sqlite", () => {
      const db = openBackupSourceDb(options.dbPath);
      try {
        db.exec(`VACUUM INTO '${escapeSqlString(databasePath)}'`);
      } finally {
        db.close();
      }
    });
    restrictPrivatePath(databasePath, "backup.database");

    const settingsSource = path.join(options.homeDir, "settings.json");
    let settingsPath: string | undefined;
    if (startupStep("backup.settings_check", "fs", () => fs.lstatSync(settingsSource, { throwIfNoEntry: false }))) {
      const destination = path.join(directory, "settings.json");
      // Tighten the source before copying. Never overwrite an unexpected destination.
      restrictPrivatePath(settingsSource, "backup.settings_source");
      startupStep("backup.settings_write", "fs", () => fs.copyFileSync(settingsSource, destination, fs.constants.COPYFILE_EXCL));
      restrictPrivatePath(destination, "backup.settings_copy");
      settingsPath = destination;
    }
    const manifestPath = path.join(directory, "backup.json");
    startupStep("backup.manifest_write", "fs", () => fs.writeFileSync(manifestPath, JSON.stringify({
      schemaVersion: 1,
      createdAt: Date.now(),
      kind: "pre-plugin-kernel-migration",
      database: path.basename(databasePath),
      settings: settingsPath ? path.basename(settingsPath) : undefined
    }, null, 2), { mode: 0o600, flag: "wx" }));
    restrictPrivatePath(manifestPath, "backup.manifest");
    return { directory, databasePath, settingsPath, manifestPath };
  } catch (error) {
    try {
      startupStep("backup.cleanup", "fs", () => {
        const current = fs.lstatSync(directory, { throwIfNoEntry: false });
        if (!current) return;
        if (!current.isDirectory() || current.dev !== owned.dev || current.ino !== owned.ino) {
          throw new Error("备份目录已更换，已跳过清理");
        }
        fs.rmSync(directory, { recursive: true, force: true });
      });
    } catch { /* cleanup has its own diagnostic; do not mask the first failure */ }
    throw error;
  }
}

/**
 * 离线回滚：必须先停止 Daemon。恢复后删除旧 WAL/SHM，防止旧日志回放覆盖备份。
 * 不自动删除备份本身。
 */
export function restorePluginMigrationBackup(options: {
  backupDatabasePath: string;
  dbPath: string;
  settingsBackupPath?: string;
  homeDir: string;
  daemonRunning?: boolean;
}): { restored: true } {
  if (options.daemonRunning !== false) {
    throw new Error("恢复备份前必须停止 Daemon，并显式确认 daemonRunning=false");
  }
  const backup = path.resolve(options.backupDatabasePath);
  const backupRoot = path.resolve(options.homeDir, "backups");
  if (!backup.startsWith(`${backupRoot}${path.sep}`)) throw new Error("只允许从 ~/.myagent/backups 恢复");
  if (!fs.existsSync(backup)) throw new Error(`备份数据库不存在: ${backup}`);
  const target = path.resolve(options.dbPath);
  fs.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  if (fs.existsSync(target)) secureCopy(target, `${target}.before-rollback-${Date.now()}`);
  secureCopy(backup, target);
  for (const suffix of ["-wal", "-shm"]) fs.rmSync(`${target}${suffix}`, { force: true });
  if (options.settingsBackupPath) {
    const settings = path.resolve(options.settingsBackupPath);
    if (!settings.startsWith(`${backupRoot}${path.sep}`) || !fs.existsSync(settings)) throw new Error("设置备份路径非法或不存在");
    secureCopy(settings, path.join(options.homeDir, "settings.json"));
  }
  return { restored: true };
}
