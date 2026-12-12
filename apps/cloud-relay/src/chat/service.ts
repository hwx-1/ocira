import { randomId } from "../auth/tokens.js";
import type { RelayDb } from "../db/index.js";

/**
 * 手机端对话存储（云端权威）：
 * - conversations / messages 由网关落库，客户端只持有 conversationId；
 * - memories 为全局共享池，注入与提炼都受 chat_prefs.memory_enabled 控制。
 */

/** 旧客户端首屏默认读取条数；仅限制返回数量，不再自动淘汰历史消息。 */
export const MESSAGE_RETENTION = 200;
/** 记忆池上限（超出淘汰最旧） */
export const MEMORY_LIMIT = 100;
/** 单次注入的记忆条数 */
export const MEMORY_INJECT_LIMIT = 20;

export interface ChatConversationView {
  id: string;
  title: string;
  preview: string;
  messageCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface ChatStoredMessage {
  id: string;
  role: "user" | "assistant" | "system";
  content: string;
  modelId: string | null;
  createdAt: number;
}

export interface ChatMemoryView {
  id: string;
  content: string;
  createdAt: number;
}

interface ConversationRow {
  id: string;
  title: string;
  preview: string | null;
  message_count: string | number;
  created_at: string | number;
  updated_at: string | number;
}

interface MessageRow {
  id: string;
  role: string;
  content: string;
  model_id: string | null;
  created_at: string | number;
}

interface MemoryRow {
  id: string;
  content: string;
  created_at: string | number;
}

function num(value: string | number | null | undefined): number {
  return Number(value ?? 0);
}

function asRole(value: string): ChatStoredMessage["role"] {
  return value === "assistant" || value === "system" ? value : "user";
}

/** 会话标题：首条用户消息取首行前 20 字，空白会话用默认标题 */
export function deriveTitle(text: string): string {
  const firstLine = text.split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? "";
  const title = firstLine.slice(0, 20);
  return title || "新对话";
}

export class ChatService {
  constructor(private readonly db: RelayDb) {}

  // ---------- 偏好 ----------

  public async isMemoryEnabled(userId: string): Promise<boolean> {
    const rows = await this.db.query<{ memory_enabled: boolean }>(
      "SELECT memory_enabled FROM chat_prefs WHERE user_id = $1",
      [userId]
    );
    return rows[0]?.memory_enabled ?? true;
  }

  public async setMemoryEnabled(userId: string, enabled: boolean): Promise<void> {
    await this.db.query(
      `INSERT INTO chat_prefs (user_id, memory_enabled, updated_at) VALUES ($1, $2, $3)
       ON CONFLICT (user_id) DO UPDATE SET memory_enabled = $2, updated_at = $3`,
      [userId, enabled, Date.now()]
    );
  }

  // ---------- 会话 ----------

  public async listConversations(userId: string, limit = 50): Promise<ChatConversationView[]> {
    const rows = await this.db.query<ConversationRow>(
      `SELECT c.id, c.title, c.created_at, c.updated_at,
              COUNT(m.id) AS message_count,
              (SELECT content FROM chat_messages p WHERE p.conversation_id = c.id ORDER BY p.created_at DESC LIMIT 1) AS preview
       FROM chat_conversations c
       LEFT JOIN chat_messages m ON m.conversation_id = c.id
       WHERE c.user_id = $1
       GROUP BY c.id
       ORDER BY c.updated_at DESC
       LIMIT $2`,
      [userId, limit]
    );
    return rows.map((row) => ({
      id: row.id,
      title: row.title,
      preview: (row.preview ?? "").replace(/\s+/g, " ").slice(0, 80),
      messageCount: num(row.message_count),
      createdAt: num(row.created_at),
      updatedAt: num(row.updated_at)
    }));
  }

  public async createConversation(userId: string, title: string): Promise<string> {
    const id = randomId("conv");
    const now = Date.now();
    await this.db.query(
      "INSERT INTO chat_conversations (id, user_id, title, created_at, updated_at) VALUES ($1, $2, $3, $4, $4)",
      [id, userId, title, now]
    );
    return id;
  }

  /** 校验会话归属；不存在或不属于该用户时返回 false */
  public async ownsConversation(userId: string, conversationId: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(
      "SELECT id FROM chat_conversations WHERE id = $1 AND user_id = $2",
      [conversationId, userId]
    );
    return rows.length > 0;
  }

  public async deleteConversation(userId: string, conversationId: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(
      "DELETE FROM chat_conversations WHERE id = $1 AND user_id = $2 RETURNING id",
      [conversationId, userId]
    );
    return rows.length > 0;
  }

  public async listMessages(userId: string, conversationId: string, limit = MESSAGE_RETENTION): Promise<ChatStoredMessage[]> {
    // 取最近 limit 条后按时间升序返回
    const rows = await this.db.query<MessageRow>(
      `SELECT id, role, content, model_id, created_at FROM (
         SELECT id, role, content, model_id, created_at
         FROM chat_messages
         WHERE conversation_id = $1 AND user_id = $2
         ORDER BY created_at DESC, id DESC
         LIMIT $3
       ) t ORDER BY created_at ASC, id ASC`,
      [conversationId, userId, limit]
    );
    return rows.map((row) => ({
      id: row.id,
      role: asRole(row.role),
      content: row.content,
      modelId: row.model_id,
      createdAt: num(row.created_at)
    }));
  }

  public async appendMessage(
    userId: string,
    conversationId: string,
    message: {
      role: ChatStoredMessage["role"];
      content: string;
      modelId?: string | null;
      /** 客户端稳定消息 ID：同一会话内重试不会重复落库 */
      clientMessageId?: string | null;
    }
  ): Promise<ChatStoredMessage> {
    const id = randomId("msg");
    const now = Date.now();
    const clientMessageId = message.clientMessageId?.trim().slice(0, 128) || null;

    if (clientMessageId) {
      // 幂等：命中已有消息直接返回，不重复写入（依赖 client_message_id 的部分唯一索引）。
      const rows = await this.db.query<MessageRow>(
        "SELECT id, role, content, model_id, created_at FROM chat_messages WHERE conversation_id = $1 AND client_message_id = $2 AND user_id = $3",
        [conversationId, clientMessageId, userId]
      );
      if (rows[0]) return this.toStoredMessage(rows[0]);
      await this.db.query(
        `INSERT INTO chat_messages (id, conversation_id, user_id, role, content, model_id, created_at, client_message_id)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         ON CONFLICT (conversation_id, client_message_id) WHERE client_message_id IS NOT NULL DO NOTHING`,
        [id, conversationId, userId, message.role, message.content, message.modelId ?? null, now, clientMessageId]
      );
      const saved = await this.db.query<MessageRow>(
        "SELECT id, role, content, model_id, created_at FROM chat_messages WHERE conversation_id = $1 AND client_message_id = $2 AND user_id = $3",
        [conversationId, clientMessageId, userId]
      );
      await this.db.query(
        "UPDATE chat_conversations SET updated_at = $2 WHERE id = $1 AND user_id = $3",
        [conversationId, now, userId]
      );
      return saved[0]
        ? this.toStoredMessage(saved[0])
        : { id, role: message.role, content: message.content, modelId: message.modelId ?? null, createdAt: now };
    }

    await this.db.query(
      "INSERT INTO chat_messages (id, conversation_id, user_id, role, content, model_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [id, conversationId, userId, message.role, message.content, message.modelId ?? null, now]
    );
    await this.db.query(
      "UPDATE chat_conversations SET updated_at = $2 WHERE id = $1 AND user_id = $3",
      [conversationId, now, userId]
    );
    return { id, role: message.role, content: message.content, modelId: message.modelId ?? null, createdAt: now };
  }

  private toStoredMessage(row: MessageRow): ChatStoredMessage {
    return {
      id: row.id,
      role: asRole(row.role),
      content: row.content,
      modelId: row.model_id,
      createdAt: num(row.created_at)
    };
  }

  public async countAssistantMessages(conversationId: string): Promise<number> {
    const rows = await this.db.query<{ count: string | number }>(
      "SELECT COUNT(*) AS count FROM chat_messages WHERE conversation_id = $1 AND role = 'assistant'",
      [conversationId]
    );
    return num(rows[0]?.count);
  }

  // ---------- 记忆 ----------

  public async listMemories(userId: string, limit = MEMORY_LIMIT): Promise<ChatMemoryView[]> {
    const rows = await this.db.query<MemoryRow>(
      "SELECT id, content, created_at FROM chat_memories WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2",
      [userId, limit]
    );
    return rows.map((row) => ({ id: row.id, content: row.content, createdAt: num(row.created_at) }));
  }

  public async recentMemories(userId: string, limit = MEMORY_INJECT_LIMIT): Promise<string[]> {
    const rows = await this.db.query<{ content: string }>(
      "SELECT content FROM chat_memories WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2",
      [userId, limit]
    );
    return rows.map((row) => row.content);
  }

  /**
   * 批量写入提炼出的记忆，按内容去重（同一用户重复条目跳过），并裁剪到上限。
   * 返回实际新增条数。
   */
  public async addMemories(userId: string, conversationId: string | null, items: string[]): Promise<number> {
    const cleaned = [...new Set(items.map((item) => item.trim()).filter((item) => item.length > 0))].slice(0, 5);
    if (cleaned.length === 0) return 0;
    const existing = new Set(
      (await this.db.query<{ content: string }>("SELECT content FROM chat_memories WHERE user_id = $1", [userId])).map(
        (row) => row.content
      )
    );
    let added = 0;
    for (const content of cleaned) {
      if (existing.has(content)) continue;
      await this.db.query(
        "INSERT INTO chat_memories (id, user_id, content, source_conversation_id, created_at) VALUES ($1, $2, $3, $4, $5)",
        [randomId("mem"), userId, content, conversationId, Date.now()]
      );
      existing.add(content);
      added += 1;
    }
    if (added > 0) await this.pruneMemories(userId);
    return added;
  }

  private async pruneMemories(userId: string): Promise<void> {
    await this.db.query(
      `DELETE FROM chat_memories WHERE user_id = $1 AND id NOT IN (
         SELECT id FROM chat_memories WHERE user_id = $1 ORDER BY created_at DESC, id DESC LIMIT $2
       )`,
      [userId, MEMORY_LIMIT]
    );
  }

  public async deleteMemory(userId: string, memoryId: string): Promise<boolean> {
    const rows = await this.db.query<{ id: string }>(
      "DELETE FROM chat_memories WHERE id = $1 AND user_id = $2 RETURNING id",
      [memoryId, userId]
    );
    return rows.length > 0;
  }

  /** 清空该账号的全部记忆条目（保留对话历史） */
  public async clearMemories(userId: string): Promise<void> {
    await this.db.query("DELETE FROM chat_memories WHERE user_id = $1", [userId]);
  }

  /** 清空该账号的全部对话数据（会话、消息、记忆），偏好保留 */
  public async clearAll(userId: string): Promise<void> {
    await this.db.query("DELETE FROM chat_messages WHERE user_id = $1", [userId]);
    await this.db.query("DELETE FROM chat_conversations WHERE user_id = $1", [userId]);
    await this.db.query("DELETE FROM chat_memories WHERE user_id = $1", [userId]);
  }
}
