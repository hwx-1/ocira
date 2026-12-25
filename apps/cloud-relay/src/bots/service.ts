import { CloudBotIdSchema, CloudBotWriteSchema } from "@myagent/protocol-sdk";
import { CloudApiError } from "../auth/service.js";
import { sha256 } from "../auth/tokens.js";
import type { RelayDb } from "../db/index.js";

export class AccountBotService {
  constructor(private readonly db: RelayDb) {}

  private async requireActive(userId: string) {
    const [user] = await this.db.query("SELECT id FROM users WHERE id=$1 AND status='active'", [userId]);
    if (!user) throw new CloudApiError(-32600, 403, "账号不可用");
  }

  async list(userId: string) {
    await this.requireActive(userId);
    const bots = await this.db.query<{ id: string; version: string | null }>(
      "SELECT bot_id AS id, version FROM account_bots WHERE user_id=$1 ORDER BY bot_id", [userId]);
    return { userId, bots };
  }

  async get(userId: string, id: string) {
    CloudBotIdSchema.parse(id);
    await this.requireActive(userId);
    const [row] = await this.db.query<{ version: string; profile: string }>(
      "SELECT version, profile FROM account_bots WHERE user_id=$1 AND bot_id=$2 AND version IS NOT NULL", [userId, id]);
    if (!row) throw new CloudApiError(-32602, 404, "Bot 备份不存在");
    return { id, version: row.version, profile: JSON.parse(row.profile) };
  }

  async put(userId: string, id: string, body: unknown) {
    CloudBotIdSchema.parse(id);
    await this.requireActive(userId);
    const { baseVersion, profile } = CloudBotWriteSchema.parse(body);
    const content = JSON.stringify(profile);
    const version = sha256(content);
    // A single conditional write handles concurrent edits, retries and deletion.
    // SQL NULL never matches a version, including an initial upload's null base.
    const rows = await this.db.query(
      `INSERT INTO account_bots (user_id, bot_id, version, profile) VALUES ($1,$2,$3,$4)
       ON CONFLICT (user_id, bot_id) DO UPDATE SET version=excluded.version, profile=excluded.profile
       WHERE account_bots.version=$5 OR account_bots.version=excluded.version RETURNING version`,
      [userId, id, version, content, baseVersion]);
    if (!rows.length) throw new CloudApiError(-32602, 409, "Bot 备份已更改或删除");
    return { version };
  }

  async remove(userId: string, id: string) {
    CloudBotIdSchema.parse(id);
    await this.requireActive(userId);
    await this.db.query(
      `INSERT INTO account_bots (user_id, bot_id) VALUES ($1,$2)
       ON CONFLICT (user_id, bot_id) DO UPDATE SET version=NULL, profile=NULL`, [userId, id]);
    return { deleted: true };
  }
}
