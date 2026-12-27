import type Database from "better-sqlite3";
import { createRequire } from "node:module";

const nodeRequire = createRequire(import.meta.url);

// Bun 单文件编译（bun build --compile）产物中，better-sqlite3 的原生 bindings
// 无法在 /$bunfs/ 虚拟路径下解析模块根目录，构造时直接崩溃。
// 因此 Bun 运行时改用内置 bun:sqlite，并补齐本文件用到的 better-sqlite3 API
// （exec / pragma / prepare().run/get/all / transaction）的最小兼容层；
// Node/tsx 开发环境仍走 better-sqlite3，行为不变。
export function openDatabase(dbPath: string): Database.Database {
  if (process.versions.bun) {
    const { Database: BunDatabase } = nodeRequire("bun:sqlite");
    const raw = new BunDatabase(dbPath);
    // better-sqlite3 不允许绑定 undefined，调用方均以 null 表达空值；
    // bun:sqlite 遇 undefined 会抛错，这里统一归一化，保持两侧语义一致。
    const normalizeArgs = (args: unknown[]) => args.map((a) => (a === undefined ? null : a));
    const adapter = {
      get inTransaction() { return raw.inTransaction; },
      exec: (sql: string) => raw.exec(sql),
      pragma: (source: string) => raw.query(`PRAGMA ${source}`).all(),
      prepare: (sql: string) => {
        const stmt = raw.prepare(sql);
        return {
          run: (...args: unknown[]) => stmt.run(...normalizeArgs(args)),
          // better-sqlite3 无结果时返回 undefined，bun:sqlite 返回 null，对齐前者
          get: (...args: unknown[]) => stmt.get(...normalizeArgs(args)) ?? undefined,
          all: (...args: unknown[]) => stmt.all(...normalizeArgs(args)),
          iterate: (...args: unknown[]) => stmt.iterate(...normalizeArgs(args))
        };
      },
      transaction: (fn: (...args: unknown[]) => unknown) => raw.transaction(fn),
      close: () => raw.close()
    };
    return adapter as unknown as Database.Database;
  }
  const BetterSqlite3 = nodeRequire("better-sqlite3");
  return new BetterSqlite3(dbPath);
}
