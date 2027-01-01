import { listVisible } from "../visible-rows.js";
import { recordChange } from "../history-journal.js";
import type Database from "better-sqlite3";
import path from "node:path";
import { deriveConversationTitle, type ChatTurnTarget, type ChatSessionInfo } from "@myagent/protocol-sdk";
import { botCloudOwner } from "../../system/bot-identity.js";
import { VISIBLE_BOT } from "../bots/records.js";
import type { NewChatMessage, createMessagesRepository } from "./messages.js";
import type { createProjectsRepository } from "../projects.js";

export type ChatSessionRow = Omit<ChatSessionInfo, "messageCount" | "botId"> & {
  groupId: string | null;
  botId: string | null;
  projectPath: string | null;
  archivedAt: number | null;
};

export function createChatsRepository(
  db: Database.Database,
  projects: Pick<ReturnType<typeof createProjectsRepository>, "getProject">,
  messages: Pick<ReturnType<typeof createMessagesRepository>, "appendChatMessage">
) {
  function createChatSession(id: string, title: string, botId: string | null = null, projectPath?: string) {
    const now = Date.now();
    const registeredPath = projectPath && path.isAbsolute(projectPath) && !projectPath.includes("\0")
      ? projects.getProject(path.resolve(projectPath))?.path : undefined;
    db.prepare("INSERT INTO chat_sessions (id, title, bot_id, project_path, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run(id, title, botId, registeredPath ?? null, now, now);
  }

  function getOrCreateGroupBotChat(groupId: string, botId: string, title: string, newId: string): string {
    const now = Date.now();
    db.prepare(
      "INSERT OR IGNORE INTO chat_sessions (id, title, bot_id, group_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)"
    ).run(newId, title, botId, groupId, now, now);
    const row = db.prepare(
      "SELECT id FROM chat_sessions WHERE group_id = ? AND bot_id = ?"
    ).get(groupId, botId) as { id: string } | undefined;
    if (!row) throw new Error("无法打开群内 Bot 单聊");
    return row.id;
  }

  // Keep remote visibility separate from project_path, which controls local
  // backup and export. Never infer historical ownership from a current client.
  function recordRemoteChatOrigin(sessionId: string, pairingId: string, projectPath?: string) {
    db.prepare("INSERT INTO remote_chat_origins(session_id, pairing_id, project_path) VALUES (?, ?, ?)")
      .run(sessionId, pairingId, projectPath ?? null);
  }

  function remoteChatOrigin(sessionId: string) {
    return db.prepare("SELECT pairing_id AS pairingId, project_path AS projectPath FROM remote_chat_origins WHERE session_id = ?")
      .get(sessionId) as { pairingId: string; projectPath: string | null } | undefined;
  }

  function getChatSession(id: string): ChatSessionRow | undefined {
    return db
      .prepare("SELECT id, title, bot_id as botId, group_id as groupId, project_path as projectPath, archived_at as archivedAt, created_at as createdAt, updated_at as updatedAt FROM chat_sessions WHERE id = ?")
      .get(id) as ChatSessionRow | undefined;
  }

  function getChatCliSession(sessionId: string, cliKind: string): string | undefined {
    const row = db.prepare("SELECT cli_sessions FROM chat_sessions WHERE id = ?").get(sessionId) as { cli_sessions?: string | null } | undefined;
    if (!row?.cli_sessions) return undefined;
    try {
      const map = JSON.parse(row.cli_sessions) as Record<string, unknown>;
      return typeof map[cliKind] === "string" && map[cliKind] ? map[cliKind] : undefined;
    } catch {
      return undefined;
    }
  }

  function setChatCliSession(sessionId: string, cliKind: string, cliSessionId: string): void {
    const clean = cliSessionId.trim();
    if (!clean) return;
    const row = db.prepare("SELECT cli_sessions FROM chat_sessions WHERE id = ?").get(sessionId) as { cli_sessions?: string | null } | undefined;
    if (!row) return;
    let map: Record<string, string> = {};
    if (row.cli_sessions) {
      try {
        map = JSON.parse(row.cli_sessions) as Record<string, string>;
      } catch {
        map = {};
      }
    }
    if (map[cliKind] === clean) return;
    map[cliKind] = clean;
    db.prepare("UPDATE chat_sessions SET cli_sessions = ? WHERE id = ?").run(JSON.stringify(map), sessionId);
  }

  function appendChatTurn(input: {
    sessionId: string;
    botId?: string;
    newTitle?: string;
    projectPath?: string;
    messages: NewChatMessage[];
  }) {
    return db.transaction(() => {
      if (input.newTitle !== undefined) createChatSession(input.sessionId, input.newTitle, input.botId, input.projectPath);
      return input.messages.map((message) => messages.appendChatMessage({ sessionId: input.sessionId, ...message }));
    })();
  }

  function renameChatSession(id: string, title: string): boolean {
    return db.prepare("UPDATE chat_sessions SET title = ?, updated_at = ? WHERE id = ?").run(title, Date.now(), id).changes > 0;
  }

  function deleteChatSession(id: string): boolean {
    return db.transaction(() => {
      db.prepare("DELETE FROM chat_messages WHERE session_id = ?").run(id);
      return db.prepare("DELETE FROM chat_sessions WHERE id = ?").run(id).changes > 0;
    })();
  }

  /** A range boundary is not a message identity. Confirm the exact user
   * input and reject a changed tail or a protected execution in that tail. */
  function checkChatTarget(target: ChatTurnTarget, editing: boolean) {
    const { sessionId, messageId, expectedLastId } = target;
    const session = getChatSession(sessionId);
    if (!session || session.archivedAt != null) throw new Error("会话不存在或已归档");
    const { head } = db.prepare("SELECT MAX(id) AS head FROM chat_messages WHERE session_id=?")
      .get(sessionId) as { head: number | null };
    if (head !== expectedLastId) throw new Error("对话已更新，请刷新后重试");
    const pair = db.prepare("SELECT user_message_id AS first FROM named_agent_runs WHERE session_id=? AND message_id=?")
      .get(sessionId, messageId) as { first: number } | undefined;
    const first = pair?.first ?? messageId;
    const row = db.prepare("SELECT content FROM chat_messages WHERE session_id=? AND id=? AND role='user'")
      .get(sessionId, first) as { content: string } | undefined;
    if (!row) throw new Error("原消息已不存在或不能修改");
    if (db.prepare("SELECT 1 FROM chat_messages WHERE session_id=? AND id>=? AND task_id IS NOT NULL LIMIT 1")
      .get(sessionId, first)) throw new Error("后续含已派发任务，请在任务中补充要求");
    if ((editing || !pair) && db.prepare("SELECT 1 FROM chat_messages WHERE session_id=? AND id>=? AND named_agent_owner IS NOT NULL LIMIT 1")
      .get(sessionId, first)) throw new Error("不能覆盖智能体运行记录");
    if (pair && head !== messageId) throw new Error("请先处理后续对话");
    return { first, session, text: row.content };
  }

  function changeChatTurn(target: ChatTurnTarget, replacement?: { user: NewChatMessage; assistant: NewChatMessage }) {
    return db.transaction(() => {
      const { first, session, text } = checkChatTarget(target, !!replacement);
      const initial = !db.prepare("SELECT 1 FROM chat_messages WHERE session_id=? AND id<? LIMIT 1").get(session.id, first);
      const deleted = recallChatMessagesFrom(session.id, first);
      const derivedText = deriveConversationTitle(text);
      if (initial && !session.groupId && (session.title === derivedText || session.title === text.slice(0, 40))) {
        renameChatSession(session.id, replacement ? deriveConversationTitle(replacement.user.content) : "新对话");
      }
      const ids = replacement ? appendChatTurn({ sessionId: session.id, messages: [replacement.user, replacement.assistant] }) : [];
      return { deleted, ids };
    })();
  }

  /** Internal range deletion. RPC commands go through changeChatTurn. */
  function recallChatMessagesFrom(sessionId: string, messageId: number): number {
    return db.transaction(() => {
      // A named-agent turn is indivisible. Recalling either half removes both.
      const pair = db.prepare("SELECT user_message_id FROM named_agent_runs WHERE session_id = ? AND message_id = ?")
        .get(sessionId, messageId) as { user_message_id: number } | undefined;
      const fromId = pair?.user_message_id ?? messageId;
      if (!db.prepare("SELECT 1 FROM chat_messages WHERE session_id=? AND id=? AND role='user'").get(sessionId, fromId)) {
        throw new Error("原消息已不存在或不能修改");
      }
      const first = db.prepare("SELECT id,content FROM chat_messages WHERE session_id=? AND role='user' AND named_agent_owner IS NULL ORDER BY id LIMIT 1")
        .get(sessionId) as { id: number; content: string } | undefined;
      const { throughId } = db.prepare("SELECT MAX(id) throughId FROM chat_messages WHERE session_id=? AND named_agent_owner IS NULL")
        .get(sessionId) as { throughId: number | null };
      const deleted = db.prepare("DELETE FROM chat_messages WHERE session_id = ? AND id >= ?").run(sessionId, fromId).changes;
      if (throughId && throughId >= fromId) {
        const resetTitle = !!first && first.id >= fromId && !!db.prepare(
          "UPDATE chat_sessions SET title='新对话' WHERE id=? AND group_id IS NULL AND title IN (?,?)"
        ).run(sessionId, deriveConversationTitle(first.content), first.content.slice(0, 40)).changes;
        recordChange(db, { kind: "messages", localId: sessionId, fromId: Math.max(1, fromId), throughId, resetTitle });
      }
      if (deleted > 0) {
        db.prepare("UPDATE chat_sessions SET updated_at = ?, cli_sessions = NULL WHERE id = ?").run(Date.now(), sessionId);
      }
      return deleted;
    })();
  }

  function listChatSessions(limit = 100, botId: string | null = null, owner?: string,
    visible?: (row: ChatSessionInfo) => boolean): ChatSessionInfo[] {
    return listVisible(db,
        `SELECT s.id, s.title, s.bot_id as botId, s.created_at as createdAt, s.updated_at as updatedAt,
                s.project_path as projectPath, (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) as messageCount
         FROM chat_sessions s WHERE s.archived_at IS NULL AND s.group_id IS NULL AND s.bot_id IS ?
           AND (s.bot_id IS NULL OR s.bot_id ${VISIBLE_BOT})
           AND NOT EXISTS (SELECT 1 FROM named_agent_runs a WHERE a.session_id = s.id AND a.owner IS NOT ?)
         ORDER BY s.updated_at DESC, s.rowid DESC`,
      [botId, botCloudOwner(), owner ?? null], limit, visible);
  }

  /** 已归档会话（设置页「已归档会话」）；按归档时间倒序 */
  function listArchivedChatSessions(limit = 100, botId: string | null = null, owner?: string,
    visible?: (row: ChatSessionInfo) => boolean): ChatSessionInfo[] {
    return listVisible(db,
        `SELECT s.id, s.title, s.bot_id as botId, s.created_at as createdAt, s.updated_at as updatedAt,
                s.archived_at as archivedAt, b.name as botName,
                COALESCE(s.project_path, (SELECT t.workspace_path FROM chat_messages m JOIN tasks t ON t.id = m.task_id
                          WHERE m.session_id = s.id ORDER BY m.id DESC LIMIT 1), b.project_path) as projectPath,
                (SELECT COUNT(*) FROM chat_messages m WHERE m.session_id = s.id) as messageCount
         FROM chat_sessions s LEFT JOIN bots b ON b.id = s.bot_id
         WHERE s.archived_at IS NOT NULL AND s.group_id IS NULL AND (? IS NULL OR s.bot_id = ?)
           AND (s.bot_id IS NULL OR s.bot_id ${VISIBLE_BOT})
           AND NOT EXISTS (SELECT 1 FROM named_agent_runs a WHERE a.session_id = s.id AND a.owner IS NOT ?)
         ORDER BY s.archived_at DESC`,
      [botId, botId, botCloudOwner(), owner ?? null], limit, visible);
  }

  function setChatSessionArchived(id: string, archived: boolean): boolean {
    return (
      db
        .prepare("UPDATE chat_sessions SET archived_at = ? WHERE id = ?")
        .run(archived ? Date.now() : null, id).changes > 0
    );
  }

  return {
    recordRemoteChatOrigin, remoteChatOrigin, createChatSession, getOrCreateGroupBotChat, getChatSession, getChatCliSession, setChatCliSession,
    appendChatTurn, renameChatSession, deleteChatSession, checkChatTarget, changeChatTurn, recallChatMessagesFrom, listChatSessions,
    listArchivedChatSessions, setChatSessionArchived
  };
}
