/**
 * PGlite → Postgres(RDS) 全量迁移 + 行数校验。
 *
 * 用法（在服务器 cloud-relay 目录，服务已停止写入时执行）：
 *   node scripts/migrate-to-postgres.mjs \
 *     --source ~/.myagent-cloud-relay/pgdata \
 *     --target "postgresql://user:pass@host:5432/db?sslmode=require"
 *
 * 说明：
 * - 目标库会先跑完 migrations/001..009（与线上启动一致），已存在的表不会被重建。
 * - 按外键依赖顺序逐表复制；已存在的行使用 ON CONFLICT DO NOTHING，可重复执行。
 * - 结束后打印每张表源/目标行数，任意不一致则以非 0 退出。
 * - 密码建议通过环境变量 TARGET_DATABASE_URL 传入，避免进入 shell 历史。
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";
import postgres from "postgres";

const args = process.argv.slice(2);
function arg(name, fallback = "") {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? args[index + 1] ?? fallback : fallback;
}

const sourceDir = path.resolve(arg("source", path.join(process.env.CLOUD_RELAY_HOME || "", "pgdata")));
const targetUrl = arg("target", process.env.TARGET_DATABASE_URL || "");

if (!fs.existsSync(sourceDir)) {
  console.error(`✗ 源 PGlite 目录不存在: ${sourceDir}`);
  process.exit(1);
}
if (!/^postgres(ql)?:\/\//.test(targetUrl)) {
  console.error("✗ 需要 --target 或 TARGET_DATABASE_URL 指向 Postgres 连接串");
  process.exit(1);
}

/** 外键依赖顺序：父表在前。与 migrations/*.sql 的实际表名严格对齐。 */
const TABLE_ORDER = [
  "users",
  "oauth_accounts",
  "auth_sessions",
  "email_codes",
  "oauth_flows",
  "push_settings",
  "devices",
  "desktop_auth_pending",
  "billing_accounts",
  "billing_orders",
  "billing_ledger",
  "redeem_codes",
  "redeem_records",
  "ai_usage_logs",
  "remote_hosts",
  "remote_pairings",
  "chat_conversations",
  "chat_messages",
  "chat_memories",
  "chat_prefs",
  "chat_memory_tombstones",
  "cloud_devices",
  "cloud_sync_tombstones",
  "cloud_attachments",
  "cloud_tasks",
  "cloud_task_rounds",
  "cloud_task_followups",
  "cloud_task_events",
  "cloud_task_approvals"
];

const MIGRATIONS_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../migrations");

async function main() {
  console.log(`源: PGlite ${sourceDir}`);
  console.log("目标: 外部 Postgres");

  const pglite = new PGlite({ dataDir: sourceDir });
  const sql = postgres(targetUrl, { prepare: false, max: 4, idle_timeout: 30, connect_timeout: 20 });

  try {
    // 1) 目标先执行迁移（幂等）
    await sql.unsafe("CREATE TABLE IF NOT EXISTS schema_migrations (version TEXT PRIMARY KEY, applied_at BIGINT NOT NULL)");
    const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
    for (const file of files) {
      const version = file.replace(/\.sql$/, "");
      const applied = await sql.unsafe("SELECT version FROM schema_migrations WHERE version = $1", [version]);
      if (applied.length > 0) continue;
      await sql.unsafe(fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
      await sql.unsafe("INSERT INTO schema_migrations (version, applied_at) VALUES ($1, $2)", [version, Date.now()]);
      console.log(`  目标已应用迁移 ${version}`);
    }

    // 2) 源实际存在的表
    const sourceTables = (
      await pglite.query(
        "SELECT table_name FROM information_schema.tables WHERE table_schema='public' AND table_type='BASE TABLE'"
      )
    ).rows.map((row) => row.table_name);
    const present = TABLE_ORDER.filter((name) => sourceTables.includes(name));
    const leftovers = sourceTables.filter(
      (name) => !TABLE_ORDER.includes(name) && name !== "schema_migrations"
    );
    if (leftovers.length > 0) {
      console.warn(`  ⚠ 迁移清单外的表将追加复制（若外键失败请补充顺序）: ${leftovers.join(", ")}`);
    }

    // 3) 逐表复制（清单内按依赖顺序，随后兜底清单外表）
    const report = [];
    for (const table of [...present, ...leftovers]) {
      const columns = (
        await pglite.query(
          "SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1 ORDER BY ordinal_position",
          [table]
        )
      ).rows.map((row) => row.column_name);
      const rows = (await pglite.query(`SELECT * FROM "${table}"`)).rows;
      // A pre-011 source has only the explicitly saved combined switch.
      if (table === "chat_prefs" && !columns.includes("memory_auto_generate")) {
        columns.push("memory_auto_generate");
        for (const row of rows) row.memory_auto_generate = row.memory_enabled === true;
      }
      let copied = 0;
      for (const row of rows) {
        const values = columns.map((column) => row[column]);
        const placeholders = columns.map((_, index) => `$${index + 1}`).join(",");
        const quoted = columns.map((column) => `"${column}"`).join(",");
        const inserted = await sql.unsafe(
          `INSERT INTO "${table}" (${quoted}) VALUES (${placeholders}) ON CONFLICT DO NOTHING`,
          values
        );
        copied += inserted.count ?? 0;
      }
      report.push({ table, source: rows.length, copied });
      console.log(`  ${table}: 源 ${rows.length} 行，新增 ${copied} 行`);
    }

    // 4) 行数校验
    console.log("\n▶ 行数校验");
    let mismatch = 0;
    for (const item of report) {
      const targetCount = Number(
        (await sql.unsafe(`SELECT COUNT(*)::int AS n FROM "${item.table}"`))[0].n
      );
      const ok = targetCount >= item.source;
      if (!ok) mismatch++;
      console.log(`  ${ok ? "✓" : "✗"} ${item.table}: 源 ${item.source} / 目标 ${targetCount}`);
    }

    if (mismatch > 0) {
      console.error(`\n✗ ${mismatch} 张表目标行数少于源，请勿切换 DATABASE_URL。`);
      process.exitCode = 1;
      return;
    }
    console.log("\n✓ 迁移完成且行数校验通过。下一步：在 .env 配置 DATABASE_URL 后重启 cloud-relay，并跑 check:prod。");
  } finally {
    await pglite.close().catch(() => undefined);
    await sql.end().catch(() => undefined);
  }
}

await main();
