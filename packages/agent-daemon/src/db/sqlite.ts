import type Database from "better-sqlite3";
import { daemonConfig } from "../config.js";
import { MemoryStore } from "../memory/storage/store.js";
import type { PluginRegistryStore } from "../plugin-registry/store.js";
import { openDatabase } from "./connection.js";
import { backupBeforePluginMigration } from "./schema/plugins.js";
import { initializeSchema } from "./schema/index.js";
import { createRepositories, type Repositories } from "./repositories.js";
import { attachDatabaseMethods, type DatabaseMethods } from "./compatibility.js";

export * from "./api.js";

export interface DaemonDatabase extends DatabaseMethods {}

export class DaemonDatabase {
  readonly db: Database.Database;
  readonly pluginRegistry: PluginRegistryStore;
  readonly memory: MemoryStore;
  readonly repositories: Repositories;

  constructor(dbPath: string) {
    this.db = openDatabase(dbPath);
    try {
      // Enabling WAL modifies the source file. A failed backup must leave it untouched.
      backupBeforePluginMigration(this.db, dbPath, daemonConfig.homeDir);
      this.db.pragma("journal_mode = WAL");
      this.pluginRegistry = this.transaction(() => initializeSchema(this.db, daemonConfig.homeDir));
      this.memory = new MemoryStore(this.db);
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
    this.db.close();
  }
}

export const daemonDb = new DaemonDatabase(daemonConfig.dbPath);
