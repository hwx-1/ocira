import { CloudMemory } from "./memory.js";
import { randomId } from "../auth/tokens.js";
import type { RelayDb } from "../db/index.js";

/**
 * 手机端对话存储（云端权威）：
 * - conversations / messages 由网关落库，客户端只持有 conversationId；
 * - 记忆按账号隔离，读写均由 CloudMemory 校验。
 */

/** 旧客户端首屏默认读取条数；仅限制返回数量，不再自动淘汰历史消息。 */
export const MESSAGE_RETENTION = 200;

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
  readonly memory: CloudMemory;

  constructor(private readonly db: RelayDb) {
    this.memory = new CloudMemory(db);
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
  ): Promise<ChatStoredMessage & { fresh: boolean }> {
    const id = randomId("msg");
    const now = Date.now();
    const clientMessageId = message.clientMessageId?.trim().slice(0, 128) || null;

    if (clientMessageId) {
      // 幂等：命中已有消息直接返回，不重复写入（依赖 client_message_id 的部分唯一索引）。
      const rows = await this.db.query<MessageRow>(
        "SELECT id, role, content, model_id, created_at FROM chat_messages WHERE conversation_id = $1 AND client_message_id = $2 AND user_id = $3",
        [conversationId, clientMessageId, userId]
      );
      if (rows[0]) return { ...this.toStoredMessage(rows[0]), fresh: false };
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
        ? { ...this.toStoredMessage(saved[0]), fresh: saved[0].id === id }
        : { id, fresh: false, role: message.role, content: message.content, modelId: message.modelId ?? null, createdAt: now };
    }

    await this.db.query(
      "INSERT INTO chat_messages (id, conversation_id, user_id, role, content, model_id, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7)",
      [id, conversationId, userId, message.role, message.content, message.modelId ?? null, now]
    );
    await this.db.query(
      "UPDATE chat_conversations SET updated_at = $2 WHERE id = $1 AND user_id = $3",
      [conversationId, now, userId]
    );
    return { id, fresh: true, role: message.role, content: message.content, modelId: message.modelId ?? null, createdAt: now };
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
}
