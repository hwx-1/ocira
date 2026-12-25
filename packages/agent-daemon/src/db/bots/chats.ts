import type Database from "better-sqlite3";

export function createBotChatsRepository(db: Database.Database) {
  /** 列出指定 Bot 的全部独立会话（Home Chat + 专题 Chat，对标 Orca `orca bot chats`）。 */
  function listBotChats(botId: string, limit = 50): Array<{
    sessionId: string;
    botId: string;
    title: string;
    isHome: boolean;
    messageCount: number;
    lastMessageSnippet: string;
    createdAt: number;
    updatedAt: number;
  }> {
    const rows = db.prepare(`
      SELECT s.id, s.title, s.created_at, s.updated_at,
        (SELECT COUNT(1) FROM chat_messages m WHERE m.session_id = s.id) AS msg_count,
        (SELECT content FROM chat_messages m WHERE m.session_id = s.id ORDER BY m.id DESC LIMIT 1) AS last_content
      FROM chat_sessions s
      WHERE s.bot_id = ? AND s.group_id IS NULL AND s.archived_at IS NULL
      ORDER BY s.updated_at DESC, s.created_at DESC
      LIMIT ?
    `).all(botId, limit) as Array<{
      id: string;
      title: string;
      created_at: number;
      updated_at: number;
      msg_count: number;
      last_content: string | null;
    }>;
    const oldestId = rows.length > 0
      ? rows.reduce((min, cur) => (cur.created_at < min.created_at ? cur : min), rows[0]).id
      : null;
    return rows.map((r) => ({
      sessionId: r.id,
      botId,
      title: r.title,
      isHome: r.id === oldestId,
      messageCount: Number(r.msg_count ?? 0),
      lastMessageSnippet: (r.last_content ?? "").replace(/\s+/g, " ").trim().slice(0, 120),
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  /** 为 Bot 新建一条命名专题会话（对标 Orca `--chat new`）。 */
  function createBotChatSession(botId: string, title: string, sessionId: string, projectPath?: string | null) {
    const now = Date.now();
    db
      .prepare("INSERT INTO chat_sessions (id, title, bot_id, group_id, project_path, created_at, updated_at) VALUES (?, ?, ?, NULL, ?, ?, ?)")
      .run(sessionId, title.trim().slice(0, 80) || "新专题对话", botId, projectPath ?? null, now, now);
    return {
      sessionId,
      botId,
      title: title.trim().slice(0, 80) || "新专题对话",
      isHome: false,
      messageCount: 0,
      lastMessageSnippet: "",
      createdAt: now,
      updatedAt: now
    };
  }

  return { listBotChats, createBotChatSession };
}
