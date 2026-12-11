import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { restorePluginMigrationBackup } from "./backup.js";

const originalEnv = {
  MYAGENT_HOME: process.env.MYAGENT_HOME,
  DAEMON_DB_PATH: process.env.DAEMON_DB_PATH,
  EXPERTS_DIR: process.env.EXPERTS_DIR
};
const home = fs.mkdtempSync(path.join(os.tmpdir(), "myagent-migration-recovery-"));
const dbPath = path.join(home, "agent-daemon.db");
const expertsDir = path.join(home, "experts");
process.env.MYAGENT_HOME = home;
process.env.DAEMON_DB_PATH = dbPath;
process.env.EXPERTS_DIR = expertsDir;

type SqliteModule = typeof import("../db/sqlite.js");
let sqliteModule: SqliteModule | undefined;

afterEach(() => {
  try { sqliteModule?.daemonDb.db.close(); } catch { /* 已关闭或初始化失败 */ }
  sqliteModule = undefined;
  vi.restoreAllMocks();
  vi.resetModules();
});

afterAll(() => {
  try { sqliteModule?.daemonDb.db.close(); } catch { /* 已关闭或初始化失败 */ }
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  fs.rmSync(home, { recursive: true, force: true });
});

const FIXTURE = {
  endpoint: {
    endpoint_id: "ep_legacy_probe",
    logical_model_id: "logical_legacy",
    provider_type: "openai-compatible",
    base_url: "https://model.invalid/v1",
    actual_model_name: "legacy-model",
    api_key: "sk-test-migration-secret-DO-NOT-LOG",
    weight: 7,
    enabled: 1,
    created_at: 1_700_000_000_000
  },
  task: {
    id: "task_legacy_probe",
    prompt: "保留任务原文：migration-task-marker",
    workspace_path: "/tmp/legacy-workspace",
    status: "completed",
    created_at: 1_700_000_001_000,
    updated_at: 1_700_000_002_000
  },
  chat: {
    id: "chat_legacy_probe",
    title: "旧会话标题",
    created_at: 1_700_000_003_000,
    updated_at: 1_700_000_004_000
  },
  chatMessage: {
    id: 1,
    session_id: "chat_legacy_probe",
    role: "user",
    content: "保留聊天消息：migration-chat-marker",
    images: null,
    created_at: 1_700_000_004_500
  },
  memory: {
    id: "memory_legacy_probe",
    scope: "project",
    project_path: "/tmp/legacy-workspace",
    content: "保留记忆：migration-memory-marker",
    created_at: 1_700_000_005_000,
    updated_at: 1_700_000_006_000
  },
  plugin: {
    id: "expert-pack-legacy",
    name: "旧专家包",
    version: "1.2.3",
    description: "旧插件描述",
    expert_ids: JSON.stringify(["expert_alpha", "expert_beta"]),
    files: JSON.stringify(["experts/alpha.md", "experts/beta.md"]),
    source: "/tmp/legacy-expert-pack.zip",
    created_at: 1_700_000_007_000
  }
};

/** 只选择旧库已有列；新增可空列/带默认值列不参与前后深比较。 */
function businessSnapshot(db: Database.Database) {
  return {
    modelEndpoints: db.prepare(`
      SELECT endpoint_id, logical_model_id, provider_type, base_url, actual_model_name,
             api_key, weight, enabled, created_at
      FROM model_endpoints ORDER BY endpoint_id
    `).all(),
    tasks: db.prepare(`
      SELECT id, prompt, workspace_path, status, created_at, updated_at
      FROM tasks ORDER BY id
    `).all(),
    chatSessions: db.prepare(`
      SELECT id, title, created_at, updated_at FROM chat_sessions ORDER BY id
    `).all(),
    chatMessages: db.prepare(`
      SELECT id, session_id, role, content, images, created_at
      FROM chat_messages ORDER BY id
    `).all(),
    memories: db.prepare(`
      SELECT id, scope, project_path, content, created_at, updated_at
      FROM memories ORDER BY id
    `).all(),
    plugins: db.prepare(`
      SELECT id, name, version, description, expert_ids, files, source, created_at
      FROM plugins ORDER BY id
    `).all()
  };
}

function createLegacyDatabase(target: string): void {
  const db = new Database(target);
  try {
    db.exec(`
      CREATE TABLE model_endpoints (
        endpoint_id TEXT PRIMARY KEY,
        logical_model_id TEXT NOT NULL,
        provider_type TEXT NOT NULL,
        base_url TEXT,
        actual_model_name TEXT NOT NULL,
        api_key TEXT NOT NULL,
        weight INTEGER NOT NULL DEFAULT 10,
        enabled INTEGER NOT NULL DEFAULT 1,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        prompt TEXT NOT NULL DEFAULT '',
        workspace_path TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'running',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE chat_sessions (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL DEFAULT '新对话',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE chat_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_id TEXT NOT NULL,
        role TEXT NOT NULL,
        content TEXT NOT NULL,
        images TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE memories (
        id TEXT PRIMARY KEY,
        scope TEXT NOT NULL DEFAULT 'global',
        project_path TEXT,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE plugins (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        version TEXT NOT NULL DEFAULT '0.0.0',
        description TEXT NOT NULL DEFAULT '',
        expert_ids TEXT NOT NULL DEFAULT '[]',
        files TEXT NOT NULL DEFAULT '[]',
        source TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL
      );
    `);

    const endpoint = FIXTURE.endpoint;
    db.prepare(`
      INSERT INTO model_endpoints VALUES (
        @endpoint_id, @logical_model_id, @provider_type, @base_url, @actual_model_name,
        @api_key, @weight, @enabled, @created_at
      )
    `).run(endpoint);
    const task = FIXTURE.task;
    db.prepare("INSERT INTO tasks VALUES (@id, @prompt, @workspace_path, @status, @created_at, @updated_at)").run(task);
    const chat = FIXTURE.chat;
    db.prepare("INSERT INTO chat_sessions VALUES (@id, @title, @created_at, @updated_at)").run(chat);
    const message = FIXTURE.chatMessage;
    db.prepare("INSERT INTO chat_messages VALUES (@id, @session_id, @role, @content, @images, @created_at)").run(message);
    const memory = FIXTURE.memory;
    db.prepare("INSERT INTO memories VALUES (@id, @scope, @project_path, @content, @created_at, @updated_at)").run(memory);
    const plugin = FIXTURE.plugin;
    db.prepare(`
      INSERT INTO plugins (id, name, version, description, expert_ids, files, source, created_at)
      VALUES (@id, @name, @version, @description, @expert_ids, @files, @source, @created_at)
    `).run(plugin);
  } finally {
    db.close();
  }
}

describe("Task 16 旧库原地迁移真实副本演练", () => {
  it("首次 plugin_v2 初始化前生成 0600 备份，业务行/关键内容与旧专家 ID 映射保持一致", async () => {
    const legacySource = path.join(home, "legacy-v1-source.db");
    createLegacyDatabase(legacySource);
    fs.copyFileSync(legacySource, dbPath);
    fs.chmodSync(dbPath, 0o600);

    const settingsPath = path.join(home, "settings.json");
    const settings = {
      approval: { policy: "always", allowedCommandPrefixes: ["/usr/bin/git status"] },
      execution: { maxConcurrentTasks: 2 }
    };
    fs.writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
    fs.chmodSync(settingsPath, 0o644);

    const remotePath = path.join(home, "remote.json");
    const remoteState = {
      schemaVersion: 2,
      hostId: "host_migration_probe",
      hostToken: "remote-token-DO-NOT-LOG",
      pairings: {
        pairing_legacy_probe: {
          id: "pairing_legacy_probe",
          name: "旧手机",
          sharedSecret: "remote-pairing-secret-DO-NOT-LOG"
        }
      }
    };
    const remoteBefore = `${JSON.stringify(remoteState)}\n`;
    fs.writeFileSync(remotePath, remoteBefore, { mode: 0o600 });

    const beforeDb = new Database(dbPath, { readonly: true });
    const before = businessSnapshot(beforeDb);
    beforeDb.close();
    expect(before.modelEndpoints).toHaveLength(1);
    expect(before.tasks).toHaveLength(1);
    expect(before.chatSessions).toHaveLength(1);
    expect(before.chatMessages).toHaveLength(1);
    expect(before.memories).toHaveLength(1);
    expect(before.plugins).toHaveLength(1);

    const logs: unknown[][] = [];
    const spies = ["log", "info", "warn", "error"].map((level) =>
      vi.spyOn(console, level as "log").mockImplementation((...args: unknown[]) => { logs.push(args); })
    );

    try {
      sqliteModule = await import("../db/sqlite.js");
      const { daemonDb } = sqliteModule;

      // 模拟旧版本只读器：只 SELECT 旧列，新增字段和 plugin_v2 表不应破坏它。
      const oldReader = new Database(dbPath, { readonly: true });
      let after: ReturnType<typeof businessSnapshot>;
      try {
        after = businessSnapshot(oldReader);
      } finally {
        oldReader.close();
      }
      expect(after).toEqual(before);

      expect(daemonDb.getTask(FIXTURE.task.id)?.prompt).toContain("migration-task-marker");
      expect(daemonDb.listChatSessions().some((chat) => chat.id === FIXTURE.chat.id)).toBe(true);
      expect(daemonDb.db.prepare("SELECT content FROM memories WHERE id = ?").get(FIXTURE.memory.id))
        .toMatchObject({ content: FIXTURE.memory.content });

      const { listPlugins } = await import("../system/plugins.js");
      const legacyPlugins = listPlugins();
      expect(legacyPlugins).toHaveLength(1);
      expect(legacyPlugins[0]).toMatchObject({
        id: FIXTURE.plugin.id,
        expertIds: ["expert_alpha", "expert_beta"],
        enabled: true
      });

      const { syncLegacyPlugins } = await import("./legacy.js");
      syncLegacyPlugins(daemonDb.pluginRegistry, legacyPlugins);
      const records = syncLegacyPlugins(daemonDb.pluginRegistry, listPlugins());
      expect(records).toHaveLength(1);
      const legacyRecord = records[0];
      expect(legacyRecord.manifestId).toBe(FIXTURE.plugin.id);
      expect(legacyRecord.id).toMatch(/^imported-folder:expert-pack-legacy:/);
      expect(legacyRecord.manifest.metadata).toMatchObject({
        legacyPluginId: FIXTURE.plugin.id,
        expertIds: ["expert_alpha", "expert_beta"]
      });
      expect(legacyRecord.enabled).toBe(true);
      expect(daemonDb.db.prepare("SELECT COUNT(*) AS count FROM plugins WHERE id = ?").get(FIXTURE.plugin.id))
        .toEqual({ count: 1 });

      const { engineSettings } = await import("../system/settings.js");
      expect(engineSettings.get().approval.policy).toBe("always");
      expect(engineSettings.get().execution.maxConcurrentTasks).toBe(2);
      expect(fs.readFileSync(remotePath, "utf8")).toBe(remoteBefore);
      expect(JSON.parse(fs.readFileSync(remotePath, "utf8")).pairings.pairing_legacy_probe.name).toBe("旧手机");

      const backupRoot = path.join(home, "backups");
      const backupDirs = fs.readdirSync(backupRoot).filter((name) => name.startsWith("plugin-kernel-"));
      expect(backupDirs).toHaveLength(1);
      const backupDirectory = path.join(backupRoot, backupDirs[0]);
      const backupDatabasePath = path.join(backupDirectory, "agent-daemon.db");
      const backupSettingsPath = path.join(backupDirectory, "settings.json");
      const manifestPath = path.join(backupDirectory, "backup.json");
      expect(fs.statSync(backupDirectory).mode & 0o777).toBe(0o700);
      expect(fs.statSync(backupDatabasePath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(backupSettingsPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(manifestPath).mode & 0o777).toBe(0o600);
      expect(fs.statSync(settingsPath).mode & 0o777).toBe(0o600);

      const backupDb = new Database(backupDatabasePath, { readonly: true });
      try {
        expect(businessSnapshot(backupDb)).toEqual(before);
        expect(backupDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='plugin_v2_records'").get())
          .toBeUndefined();
      } finally {
        backupDb.close();
      }
      const manifestText = fs.readFileSync(manifestPath, "utf8");
      const manifest = JSON.parse(manifestText);
      expect(manifest).toMatchObject({
        schemaVersion: 1,
        kind: "pre-plugin-kernel-migration",
        database: "agent-daemon.db",
        settings: "settings.json"
      });
      expect(manifestText).not.toContain(FIXTURE.endpoint.api_key);
      expect(manifestText).not.toContain(remoteState.hostToken);

      const migrationLog = logs.flat().map((value) => String(value)).join("\n");
      expect(migrationLog).toContain("首次迁移前已备份数据库");
      for (const secret of [
        FIXTURE.endpoint.api_key,
        FIXTURE.memory.content,
        FIXTURE.task.prompt,
        remoteState.hostToken,
        remoteState.pairings.pairing_legacy_probe.sharedSecret
      ]) {
        expect(migrationLog).not.toContain(secret);
      }
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
  }, 30_000);

  it("迁移语句失败会整体回滚 schema；可离线恢复并在移除故障后重新初始化", async () => {
    const failureHome = path.join(home, "failure-injection");
    const failureDbPath = path.join(failureHome, "agent-daemon.db");
    fs.mkdirSync(failureHome, { recursive: true, mode: 0o700 });
    createLegacyDatabase(failureDbPath);

    const db = new Database(failureDbPath);
    try {
      db.exec(`
        CREATE TABLE usage_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          trace_id TEXT NOT NULL
        );
        INSERT INTO usage_logs(trace_id) VALUES('task_injected_migration_failure');
        CREATE TRIGGER fail_plugin_source_backfill
        BEFORE UPDATE OF source ON usage_logs
        BEGIN
          SELECT RAISE(ABORT, 'injected migration failure');
        END;
      `);
    } finally {
      db.close();
    }

    const daemonRoot = fileURLToPath(new URL("../..", import.meta.url));
    const sqliteUrl = pathToFileURL(path.join(daemonRoot, "src/db/sqlite.ts")).href;
    const child = spawnSync(process.execPath, [
      "--import", "tsx",
      "--input-type=module",
      "--eval",
      `try { await import(${JSON.stringify(sqliteUrl)}); console.log("UNEXPECTED_MIGRATION_SUCCESS"); process.exit(2); }
       catch (error) { console.error(String(error)); process.exit(1); }`
    ], {
      cwd: daemonRoot,
      env: {
        ...process.env,
        MYAGENT_HOME: failureHome,
        DAEMON_DB_PATH: failureDbPath,
        EXPERTS_DIR: path.join(failureHome, "experts"),
        DAEMON_HOST: "127.0.0.1",
        DAEMON_PORT: "0"
      },
      encoding: "utf8",
      timeout: 30_000
    });
    expect(child.status, `stdout=${child.stdout}\nstderr=${child.stderr}`).toBe(1);
    expect(child.stderr).toContain("injected migration failure");
    expect(child.stdout).not.toContain("UNEXPECTED_MIGRATION_SUCCESS");
    expect(child.stderr).not.toContain(FIXTURE.endpoint.api_key);

    const failedDb = new Database(failureDbPath, { readonly: true });
    try {
      const columns = (table: string) => new Set(
        (failedDb.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((column) => column.name)
      );
      // initSchema 的 DDL/DML 在同一事务内：触发器中止后，先前 ALTER/CREATE 也必须回滚。
      expect(columns("tasks").has("isolation")).toBe(false);
      expect(columns("usage_logs").has("source")).toBe(false);
      expect(columns("memories").has("bot_id")).toBe(false);
      expect(columns("plugins").has("enabled")).toBe(false);
      expect(failedDb.prepare("SELECT name FROM sqlite_master WHERE name='plugin_v2_records'").get()).toBeUndefined();
      expect(failedDb.prepare("SELECT content FROM memories WHERE id = ?").get(FIXTURE.memory.id))
        .toMatchObject({ content: FIXTURE.memory.content });
    } finally {
      failedDb.close();
    }

    const backupDir = path.join(failureHome, "backups");
    const backupName = fs.readdirSync(backupDir).find((name) => name.startsWith("plugin-kernel-"));
    expect(backupName).toBeDefined();
    const backupDatabasePath = path.join(backupDir, backupName!, "agent-daemon.db");
    fs.writeFileSync(`${failureDbPath}-wal`, "stale-wal");
    fs.writeFileSync(`${failureDbPath}-shm`, "stale-shm");
    restorePluginMigrationBackup({
      backupDatabasePath,
      dbPath: failureDbPath,
      homeDir: failureHome,
      daemonRunning: false
    });
    expect(fs.existsSync(`${failureDbPath}-wal`)).toBe(false);
    expect(fs.existsSync(`${failureDbPath}-shm`)).toBe(false);

    const restoredDb = new Database(failureDbPath);
    try {
      expect(businessSnapshot(restoredDb).tasks).toHaveLength(1);
      expect((restoredDb.prepare("PRAGMA table_info(tasks)").all() as Array<{ name: string }>)
        .some((column) => column.name === "isolation")).toBe(false);
      expect(restoredDb.prepare("SELECT name FROM sqlite_master WHERE name='plugin_v2_records'").get()).toBeUndefined();
      // 仅移除人工故障触发器，代表排障后允许重新执行迁移；不修改任何业务行。
      restoredDb.exec("DROP TRIGGER fail_plugin_source_backfill");
    } finally {
      restoredDb.close();
    }

    const previousHome = process.env.MYAGENT_HOME;
    const previousDbPath = process.env.DAEMON_DB_PATH;
    process.env.MYAGENT_HOME = failureHome;
    process.env.DAEMON_DB_PATH = failureDbPath;
    try {
      sqliteModule = await import("../db/sqlite.js");
      const { daemonDb } = sqliteModule;
      const migrated = new Database(failureDbPath, { readonly: true });
      try {
        const rows = businessSnapshot(migrated);
        expect(rows.modelEndpoints[0]).toMatchObject({ endpoint_id: FIXTURE.endpoint.endpoint_id });
        expect(rows.tasks[0]).toMatchObject({ id: FIXTURE.task.id, prompt: FIXTURE.task.prompt });
        expect(rows.chatSessions[0]).toMatchObject({ id: FIXTURE.chat.id, title: FIXTURE.chat.title });
        expect(rows.chatMessages[0]).toMatchObject({ content: FIXTURE.chatMessage.content });
        expect(rows.memories[0]).toMatchObject({ content: FIXTURE.memory.content });
        expect(rows.plugins[0]).toMatchObject({ id: FIXTURE.plugin.id, expert_ids: FIXTURE.plugin.expert_ids });
      } finally {
        migrated.close();
      }
      expect(daemonDb.getTask(FIXTURE.task.id)?.status).toBe("completed");
      expect(daemonDb.listChatSessions()[0]?.messageCount).toBe(1);
      expect(daemonDb.pluginRegistry.list()).toEqual([]);

      // 关闭进程内 SQLite，避免与即将启动的真实 Daemon 重复写连接；随后走 RPC 验证恢复结果。
      daemonDb.db.close();
      sqliteModule = undefined;
      const { startIsolatedDaemon } = await import("../testing/isolated-daemon.js");
      const recovered = await startIsolatedDaemon({
        workspace: failureHome,
        env: {
          MYAGENT_HOME: failureHome,
          DAEMON_DB_PATH: failureDbPath,
          EXPERTS_DIR: path.join(failureHome, "experts")
        }
      });
      try {
        const health = await fetch(`http://127.0.0.1:${recovered.port}/health`);
        expect(health.ok).toBe(true);
        const tasks = await recovered.rpc<Array<{ id: string; prompt: string }>>("task.list", { limit: 20 });
        expect(tasks.some((task) => task.id === FIXTURE.task.id && task.prompt === FIXTURE.task.prompt)).toBe(true);
        const sessions = await recovered.rpc<Array<{ id: string; title: string; messageCount?: number }>>("chat.sessions");
        expect(sessions.some((session) => session.id === FIXTURE.chat.id && session.title === FIXTURE.chat.title)).toBe(true);
        const models = await recovered.rpc<{ endpoints: unknown[]; taskModels: unknown[] }>("models.snapshot");
        expect(Array.isArray(models.endpoints)).toBe(true);
        expect(Array.isArray(models.taskModels)).toBe(true);
        const plugins = await recovered.rpc<{ plugins: unknown[] }>("pluginV2.list");
        expect(Array.isArray(plugins.plugins)).toBe(true);
      } finally {
        await recovered.stop();
      }
    } finally {
      if (previousHome === undefined) delete process.env.MYAGENT_HOME;
      else process.env.MYAGENT_HOME = previousHome;
      if (previousDbPath === undefined) delete process.env.DAEMON_DB_PATH;
      else process.env.DAEMON_DB_PATH = previousDbPath;
    }
  }, 30_000);
});
