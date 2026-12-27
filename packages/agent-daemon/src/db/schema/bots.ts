import type Database from "better-sqlite3";
import path from "node:path";
import { wasLegacyDefault } from "../../system/bot-identity.js";
import { BOT_SELECT, clearBotCliSessions, type BotRow } from "../bots/records.js";

export const botTables = `
      CREATE TABLE IF NOT EXISTS bots (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        avatar TEXT NOT NULL DEFAULT 'bot',
        expert_id TEXT NOT NULL DEFAULT '',
        legacy_expert_id TEXT,
        persona TEXT NOT NULL DEFAULT '',
        preferred_model_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      -- Kept after local deletion so an offline delete survives a restart.
      CREATE TABLE IF NOT EXISTS bot_cloud_state (
        bot_id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        version TEXT,
        deleted INTEGER NOT NULL DEFAULT 0
      );
`;

export function migrateBotRunner(db: Database.Database) {
  const botRunnerCols = db.prepare("PRAGMA table_info(bots)").all() as { name: string }[];
  if (!botRunnerCols.some((c) => c.name === "agent_runner")) {
    db.exec("ALTER TABLE bots ADD COLUMN agent_runner TEXT NOT NULL DEFAULT 'builtin'");
  }
}

export function migrateBotProfiles(db: Database.Database) {
  // 迁移：Orca 式 Bot 档案扩展（目录 / 默认项目 / 开关 / 自动任务审批模式）
  const botCols = db.prepare("PRAGMA table_info(bots)").all() as { name: string }[];
  const botAdditions: Array<[string, string]> = [
    ["reasoning_effort", "TEXT NOT NULL DEFAULT 'default'"],
    ["directory", "TEXT"],
    ["project_path", "TEXT"],
    ["enabled", "INTEGER NOT NULL DEFAULT 1"],
    ["approval_mode", "TEXT NOT NULL DEFAULT 'manual'"],
    ["created_by", "TEXT NOT NULL DEFAULT 'owner'"]
  ];
  for (const [name, decl] of botAdditions) {
    if (!botCols.some((c) => c.name === name)) db.exec(`ALTER TABLE bots ADD COLUMN ${name} ${decl}`);
  }
  return botCols;
}

export function backfillBotProfiles(db: Database.Database, homeDir: string, botCols: readonly { name: string }[]) {
  // 旧 Bot 没有目录：使用稳定 id 生成路径，读取档案时再惰性创建 SOUL/MEMORY。
  const botsWithoutDir = db.prepare("SELECT id, name FROM bots WHERE directory IS NULL OR directory = ''").all() as { id: string; name: string }[];
  const updateBotDir = db.prepare("UPDATE bots SET directory = ? WHERE id = ?");
  for (const bot of botsWithoutDir) {
    const slug = String(bot.name).toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 32) || "bot";
    updateBotDir.run(path.join(homeDir, "bots", `${slug}-${bot.id.replace(/^bot_/, "").slice(0, 12)}`), bot.id);
  }
  // 只在升级旧表时识别一次。保留旧 ID 供恢复，避免把用户再次手选的同一专家误判为默认值。
  if (!botCols.some((c) => c.name === "legacy_expert_id")) {
    db.exec("ALTER TABLE bots ADD COLUMN legacy_expert_id TEXT");
    const retire = db.prepare("UPDATE bots SET legacy_expert_id = expert_id, expert_id = '' WHERE id = ?");
    for (const bot of db.prepare(BOT_SELECT).all() as BotRow[]) {
      if (wasLegacyDefault(bot)) {
        retire.run(bot.id);
        clearBotCliSessions(db, bot.id);
      }
    }
  }
}
