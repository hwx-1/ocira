import type Database from "better-sqlite3";
import { botCloudOwner } from "../../system/bot-identity.js";
import { VISIBLE_BOT } from "./records.js";

export function createBotOwnershipRepository(db: Database.Database) {
  /** Old databases have no Bot owner. Only backfill when the account is unambiguous. */
  function bindLegacyBots(owner: string | null) {
    db.prepare("INSERT OR IGNORE INTO bot_cloud_state (bot_id, owner) SELECT id, ? FROM bots").run(owner ?? "desktop");
  }

  function bindLocalBot(id: string) {
    const owner = botCloudOwner();
    if (!owner || !db.prepare("UPDATE bot_cloud_state SET owner=? WHERE bot_id=? AND owner='desktop' AND deleted=0")
      .run(owner, id).changes) throw new Error("仅可将本机 Bot 添加到当前账号");
  }

  function botVisibleToAccount(id: string): boolean {
    return !!db.prepare(`SELECT 1 WHERE ? ${VISIBLE_BOT}`).get(id, botCloudOwner());
  }

  function botCloudState(owner: string) {
    return db.prepare("SELECT bot_id AS id, version, deleted FROM bot_cloud_state WHERE owner=?").all(owner) as
      Array<{ id: string; version: string | null; deleted: number }>;
  }

  function markBotBackedUp(owner: string, id: string, version: string) {
    db.prepare("UPDATE bot_cloud_state SET version=? WHERE owner=? AND bot_id=? AND deleted=0").run(version, owner, id);
  }

  function hasBotIdentity(id: string): boolean {
    return !!db.prepare("SELECT 1 FROM bots WHERE id=? UNION ALL SELECT 1 FROM bot_cloud_state WHERE bot_id=?").get(id, id);
  }

  return {
    bindLegacyBots, bindLocalBot, botVisibleToAccount, botCloudState, markBotBackedUp, hasBotIdentity
  };
}
