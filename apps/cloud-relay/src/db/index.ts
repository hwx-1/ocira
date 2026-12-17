import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";
import { relayConfig } from "../config.js";

/**
 * 数据访问层：同一份 Postgres SQL 迁移，两种驱动。
 * - 生产：`postgres` 驱动连 Supabase 云 Postgres（DATABASE_URL）；
 * - 开发：内嵌 PGlite（WASM 真 Postgres），零外部依赖跑通全部 SQL 语义。
 * 上层业务只依赖 query()，迁移 Supabase ↔ 自建 Postgres 无需改业务代码。
 */
export interface RelayQuery {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
}

export interface RelayDb extends RelayQuery {
  /** Callback always uses one driver-owned, pinned connection. */
  transaction<T>(run: (tx: RelayQuery) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

class PgliteDb implements RelayDb {
  constructor(private pg: PGlite) {}

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    const res = await this.pg.query<T>(sql, params);
    return res.rows;
  }

  transaction<T>(run: (tx: RelayQuery) => Promise<T>): Promise<T> {
    return this.pg.transaction((tx) => run({
      async query<Row>(sql: string, params: unknown[] = []) {
        return (await tx.query<Row>(sql, params)).rows;
      }
    }));
  }

  async close() {
    await this.pg.close();
  }
}

class SupabaseDb implements RelayDb {
  constructor(private sql: postgres.Sql) {}

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    // unsafe + prepare:false：兼容 Supabase Transaction Pooler（6543 端口不支持 prepared statement）
    const rows = await this.sql.unsafe(sql, params as never[]);
    return rows as unknown as T[];
  }

  transaction<T>(run: (tx: RelayQuery) => Promise<T>): Promise<T> {
    return this.sql.begin((tx) => run({
      async query<Row>(sql: string, params: unknown[] = []) {
        return await tx.unsafe(sql, params as never[]) as unknown as Row[];
      }
    })) as Promise<T>;
  }

  async close() {
    await this.sql.end();
  }
}

async function runMigrations(db: RelayDb) {
  await db.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)"
  );
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");
  const files = fs
    .readdirSync(dir)
    .filter((f) => f.endsWith(".sql") && !f.startsWith("."))
    .sort();
  for (const file of files) {
    const version = file.replace(/\.sql$/, "");
    const applied = await db.query("SELECT version FROM schema_migrations WHERE version = $1", [version]);
    if (applied.length > 0) continue;
    const sql = fs.readFileSync(path.join(dir, file), "utf8");
    if (db instanceof PgliteDb) {
      // PGlite 多语句需走 exec
      await (db as unknown as { pg: PGlite }).pg.exec(sql);
    } else {
      await db.query(sql);
    }
    await db.query("INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)", [version, Date.now()]);
    console.log(`[CloudRelay] 已应用迁移 ${version}`);
  }
}

export async function createDb(): Promise<RelayDb> {
  let db: RelayDb;
  if (relayConfig.databaseUrl) {
    db = new SupabaseDb(
      postgres(relayConfig.databaseUrl, {
        prepare: false,
        max: 10,
        idle_timeout: 30,
        connect_timeout: 15
      })
    );
    console.log("[CloudRelay] 数据层：Supabase / 外部 Postgres");
  } else {
    const pg = await PGlite.create({ dataDir: relayConfig.pgliteDir });
    db = new PgliteDb(pg);
    console.log(`[CloudRelay] 数据层：本地内嵌 PGlite（开发模式）→ ${relayConfig.pgliteDir}`);
  }
  await runMigrations(db);
  return db;
}