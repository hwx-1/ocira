import { migrateGitCollab } from "./schema/git-collab.js";
import { migrateGitWorkspace } from "./schema/git-workspace.js";
import type Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { daemonConfig } from "../config.js";
import { currentMemoryOwner } from "../system/cloud-session.js";
import { MemoryStore } from "../memory/storage/store.js";
import type { PluginRegistryStore } from "../plugin-registry/store.js";
import { openDatabase } from "./connection.js";
import { backupBeforePluginMigration } from "./schema/plugins.js";
import { initializeSchema } from "./schema/index.js";
import { createRepositories, type Repositories } from "./repositories.js";
import { attachDatabaseMethods, type DatabaseMethods } from "./compatibility.js";

export * from "./api.js";

// Tools can explicitly select their own isolated database. An unconfigured
// process must acquire the engine lock before even opening the default one.
const explicitProfile = Boolean(process.env.DAEMON_DB_PATH || process.env.MYAGENT_HOME);

// A diagnostic script may import this module outside the daemon bootstrap.
// Respect the profile lock there too, before SQLite can create a file, switch
// journal modes or apply schema changes. Only bootstrap can clean stale locks.
function checkProfileLock(dbPath: string) {
  if (dbPath === ":memory:" || path.resolve(dbPath) !== path.resolve(daemonConfig.dbPath)) return;
  const lock = path.join(daemonConfig.homeDir, "engine.lock");
  try {
    const info = fs.lstatSync(lock);
    if (info.isFile() && info.size <= 64 && fs.readFileSync(lock, "utf8").trim() === String(process.pid)) return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      if (explicitProfile) return;
      throw new Error("ENGINE_LOCK_REQUIRED 访问默认资料库前须由本机引擎取得目录锁");
    }
  }
  throw new Error("ENGINE_LOCKED 数据目录已被占用或无法安全确认锁归属");
}

export interface DaemonDatabase extends DatabaseMethods {}

export class DaemonDatabase {
  readonly db: Database.Database;
  readonly pluginRegistry: PluginRegistryStore;
  readonly memory: MemoryStore;
  readonly repositories: Repositories;

  constructor(dbPath: string, memoryOwner?: () => string | undefined, requireMemoryPolicy = false) {
    checkProfileLock(dbPath);
    this.db = openDatabase(dbPath);
    try {
      // Enabling WAL modifies the source file. A failed backup must leave it untouched.
      backupBeforePluginMigration(this.db, dbPath, daemonConfig.homeDir);
      this.db.pragma("journal_mode = WAL");
      this.pluginRegistry = this.transaction(() => initializeSchema(this.db, daemonConfig.homeDir));
      this.transaction(() => migrateGitCollab(this.db));
      this.transaction(() => migrateGitWorkspace(this.db));
      this.memory = new MemoryStore(this.db, undefined, memoryOwner, requireMemoryPolicy);
      this.repositories = createRepositories(this.db, this.memory);
      attachDatabaseMethods(this, this.repositories);
    } catch (error) {
      try { this.db.close(); } catch { /* preserve the initialization error */ }
      throw error;
    }
  }

  /** Synchronous work only. Nested repository transactions share this connection. */
  transaction<T>(work: () => T): T {
    return this.db.transaction(() => {
      const result = work();
      if (result && typeof (result as { then?: unknown }).then === "function") {
        throw new TypeError("Database transactions must be synchronous");
      }
      return result;
    })();
  }

  close(): void {
    this.memory.stopWarmup();
    this.db.close();
  }
}

let active: DaemonDatabase | undefined;

function instance() {
  return active ??= new DaemonDatabase(daemonConfig.dbPath, currentMemoryOwner, true);
}

/** Importing the class for a test or a migration must never open the user's
 * default profile. Bootstrap explicitly initializes it after taking the lock.
 * Existing runtime callers and property spies keep the same singleton API. */
export const daemonDb: DaemonDatabase = new Proxy(Object.create(DaemonDatabase.prototype) as DaemonDatabase, {
  get: (_, key) => Reflect.get(instance(), key),
  set: (_, key, value) => Reflect.set(instance(), key, value),
  has: (_, key) => Reflect.has(instance(), key),
  ownKeys: () => Reflect.ownKeys(instance()),
  getOwnPropertyDescriptor: (_, key) => Reflect.getOwnPropertyDescriptor(instance(), key),
  defineProperty: (_, key, descriptor) => Reflect.defineProperty(instance(), key, descriptor),
  deleteProperty: (_, key) => Reflect.deleteProperty(instance(), key)
});

export function initializeDaemonDatabase() {
  instance();
}
