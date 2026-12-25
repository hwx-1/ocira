import type Database from "better-sqlite3";
import type { NamedAgentRun } from "@myagent/protocol-sdk";

export interface NewChatMessage {
  role: "user" | "assistant";
  content: string;
  images?: string[];
  attachmentIds?: string[];
  artifactIds?: string[];
  taskId?: string;
}

export type ChatMessageRow = Omit<NewChatMessage, "images" | "taskId" | "attachmentIds" | "artifactIds"> & {
  id: number;
  sessionId: string;
  images: string | null;
  attachmentIds: string | null;
  artifactIds: string | null;
  taskId: string | null;
  createdAt: number;
};

export function createMessagesRepository(db: Database.Database) {
  function appendChatMessage(row: NewChatMessage & { sessionId: string; createdAt?: number }) {
    const now = row.createdAt ?? Date.now();
    const inserted = db
      .prepare("INSERT INTO chat_messages (session_id, role, content, images, task_id, created_at, attachment_ids, artifact_ids) VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.sessionId, row.role, row.content, row.images?.length ? JSON.stringify(row.images) : null, row.taskId ?? null, now, row.attachmentIds?.length ? JSON.stringify(row.attachmentIds) : null, row.artifactIds?.length ? JSON.stringify(row.artifactIds) : null);
    db.prepare("UPDATE chat_sessions SET updated_at = ? WHERE id = ?").run(now, row.sessionId);
    return Number(inserted.lastInsertRowid);
  }

  // No owner means ordinary model history, plugins and non-desktop clients:
  // named-agent inputs and answers must never become implicit model context.
  function getChatMessages(sessionId: string, limit = 200, namedAgentOwner?: string) {
    const rows = db
      .prepare("SELECT id, session_id as sessionId, role, content, images, task_id as taskId, created_at as createdAt, attachment_ids as attachmentIds, artifact_ids as artifactIds FROM chat_messages WHERE session_id = ? AND (named_agent_owner IS NULL OR named_agent_owner = ?) ORDER BY id DESC LIMIT ?")
      .all(sessionId, namedAgentOwner ?? null, limit) as ChatMessageRow[];
    return rows.reverse().map((r) => ({ ...r, images: r.images ? (JSON.parse(r.images) as string[]) : null, attachmentIds: r.attachmentIds ? JSON.parse(r.attachmentIds) as string[] : undefined, artifactIds: r.artifactIds ? JSON.parse(r.artifactIds) as string[] : undefined }));
  }

  function namedAgentMessages(sessionId: string, owner: string, firstMessageId: number): Map<number, NamedAgentRun> {
    const rows = db.prepare(`SELECT message_id, payload FROM named_agent_runs
      WHERE session_id = ? AND owner = ? AND message_id >= ? ORDER BY message_id`)
      .all(sessionId, owner, firstMessageId) as { message_id: number; payload: string }[];
    return new Map(rows.map((r) => [r.message_id, JSON.parse(r.payload) as NamedAgentRun]));
  }

  /** Prove the just-committed pair without materializing any assistant answer,
   * image data, or trailing history in the memory capture path. */
  function hasCompletedChatTextPair(sessionId: string, userId: number, assistantId: number, userText: string): boolean {
    const rows = db.prepare(`SELECT id, role, task_id,
      CASE WHEN role = 'user' THEN content END AS user_text,
      CASE WHEN role = 'user' THEN images IS NULL AND attachment_ids IS NULL ELSE 0 END AS text_only
      FROM chat_messages WHERE session_id = ? ORDER BY id DESC LIMIT 2`)
      .all(sessionId) as Array<{ id: number; role: string; task_id: string | null; user_text: string | null; text_only: number }>;
    const [assistant, user] = rows;
    return Boolean(assistant?.id === assistantId && assistant.role === "assistant" && !assistant.task_id
      && user?.id === userId && user.role === "user" && !user.task_id && user.text_only
      && user.user_text?.trim() === userText.trim());
  }

  return { appendChatMessage, getChatMessages, namedAgentMessages, hasCompletedChatTextPair };
}
