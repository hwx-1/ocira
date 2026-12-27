import type { ProjectActivityItem, ProjectActivityQuery, ProjectActivityPage } from "@myagent/protocol-sdk";
import { botCloudOwner } from "../system/bot-identity.js";
import { VISIBLE_BOT } from "./bots/records.js";
import { visibleTaskTitle } from "./tasks/records.js";
import type Database from "better-sqlite3";
import { randomUUID } from "node:crypto";
import type { ProjectConversation, ProjectConversationSnapshot, ProjectConversationSummary, ProjectConversationMessage, ProjectConversationImportResult } from "@myagent/protocol-sdk";
import type { createProjectsRepository } from "./projects.js";

const PROJECT_CONVERSATION_SELECT = `SELECT id, kind, title, created_at AS createdAt, updated_at AS updatedAt,
  archived, message_count AS messageCount, imported_at AS importedAt, rowid AS cursor`;
type StoredProjectConversation = Omit<ProjectConversationSummary, "archived"> & { archived: number };

export function createProjectConversationsRepository(
  db: Database.Database,
  projects: Pick<ReturnType<typeof createProjectsRepository>, "getProject">
) {
  // Read live identities. Never populate this list from backup snapshots or
  // from a client's incomplete task/session cache.
  function listProjectActivity(query: ProjectActivityQuery, owner: string): ProjectActivityPage {
    const { projectPath, kind, before, limit } = query;
    if (!projects.getProject(projectPath)) throw new Error("目标项目未登记或已移除");
    const cloudOwner = botCloudOwner();
    const items = db.prepare(`
      WITH activity AS (
        SELECT 'task' AS kind, id, COALESCE(title, '') AS title,
          bot_id AS botId, group_id AS groupId, status, updated_at AS updatedAt
        FROM tasks WHERE workspace_path=? AND archived_at IS NULL AND untrusted_event=0
          AND (bot_id IS NULL OR bot_id ${VISIBLE_BOT})
          AND (group_id IS NULL OR EXISTS (SELECT 1 FROM groups g WHERE g.id=tasks.group_id AND g.project_path=tasks.workspace_path))
        UNION ALL
        SELECT 'chat', s.id, s.title, s.bot_id, NULL, NULL, s.updated_at
        FROM chat_sessions s WHERE s.project_path=? AND s.archived_at IS NULL AND s.group_id IS NULL
          AND (s.bot_id IS NULL OR s.bot_id ${VISIBLE_BOT})
          AND NOT EXISTS (SELECT 1 FROM named_agent_runs a WHERE a.session_id=s.id AND a.owner IS NOT ?)
        UNION ALL
        SELECT 'group', id, name, NULL, id, NULL, updated_at FROM groups WHERE project_path=?
      )
      SELECT *, CASE WHEN kind='task' AND TRIM(title)='' THEN
        (SELECT prompt FROM tasks WHERE id=activity.id) END AS firstPrompt
      FROM activity WHERE (? IS NULL OR kind=?)
        AND (? IS NULL OR (updatedAt, kind, id) < (?, ?, ?))
      ORDER BY updatedAt DESC, kind DESC, id DESC LIMIT ?
    `).all(projectPath, cloudOwner, projectPath, cloudOwner, owner, projectPath, kind ?? null, kind ?? null,
      before?.updatedAt ?? null, before?.updatedAt ?? null, before?.kind ?? null, before?.id ?? null, limit + 1)
      .map(row => {
        const { firstPrompt, ...item } = row as ProjectActivityItem & { firstPrompt: string | null };
        if (item.kind === "task") item.title = visibleTaskTitle(db, item.id, item.title, firstPrompt ?? undefined) ?? "未命名对话";
        return item;
      });
    if (items.length <= limit) return { items };
    items.pop();
    const { updatedAt, kind: lastKind, id } = items[items.length - 1];
    return { items, next: { updatedAt, kind: lastKind, id } };
  }

  function readProjectConversationSources(projectPath: string, maxConversations: number, maxMessages: number): ProjectConversation[] {
    // Never materialize tool logs, paths, prompt envelopes, group progress, approvals or attachment payloads.
    // Native sessions without recorded ownership (including private group-member chats) are intentionally excluded.
    const limitError = () => new Error("项目对话超过本次导出的大小限制，未导出不完整副本");
    type Source = Omit<ProjectConversation, "messages" | "archived"> & { id: string; archived: number };
    const present = "content <> '' AND role IN ('user', 'assistant')";
    const groupPresent = `content <> '' AND kind = 'text' AND sender IN ('user', 'bot', 'system')
      AND NOT EXISTS (SELECT 1 FROM tasks WHERE id = group_messages.task_id AND untrusted_event <> 0)`;
    const tasks = db.prepare(`
      SELECT id, 'task' AS kind, COALESCE(NULLIF(TRIM(title), ''), '任务对话') AS title,
        created_at AS createdAt, updated_at AS updatedAt, archived_at IS NOT NULL AS archived
      FROM tasks WHERE workspace_path = ? AND untrusted_event = 0
        AND EXISTS (SELECT 1 FROM task_transcript WHERE task_id = tasks.id AND ${present})
      ORDER BY id LIMIT ?
    `).all(projectPath, maxConversations + 1) as Source[];
    const chats = db.prepare(`
      SELECT id, 'chat' AS kind, title, created_at AS createdAt, updated_at AS updatedAt,
        archived_at IS NOT NULL AS archived
      FROM chat_sessions WHERE project_path = ? AND group_id IS NULL
        AND EXISTS (SELECT 1 FROM chat_messages WHERE session_id = chat_sessions.id AND named_agent_owner IS NULL AND ${present})
      ORDER BY id LIMIT ?
    `).all(projectPath, Math.max(1, maxConversations + 1 - tasks.length)) as Source[];
    const groups = db.prepare(`
      SELECT id, 'group' AS kind, name AS title, created_at AS createdAt, updated_at AS updatedAt, 0 AS archived
      FROM groups WHERE project_path = ?
        AND EXISTS (SELECT 1 FROM group_messages WHERE group_id = groups.id AND ${groupPresent})
      ORDER BY id LIMIT ?
    `).all(projectPath, Math.max(1, maxConversations + 1 - tasks.length - chats.length)) as Source[];
    const sources = [...tasks, ...chats, ...groups];
    if (sources.length > maxConversations) throw limitError();
    const exportText = "CASE WHEN length(CAST(content AS BLOB)) <= 262144 THEN content END";
    const readMessages = {
      task: db.prepare(`SELECT role, ${exportText} AS text, created_at AS createdAt FROM task_transcript
        WHERE task_id = ? AND ${present} ORDER BY round, id LIMIT ?`),
      chat: db.prepare(`SELECT role, ${exportText} AS text, created_at AS createdAt FROM chat_messages
        WHERE session_id = ? AND named_agent_owner IS NULL AND ${present} ORDER BY id LIMIT ?`),
      group: db.prepare(`SELECT CASE WHEN sender = 'bot' THEN 'assistant' ELSE sender END AS role,
        CASE WHEN sender = 'bot' THEN NULLIF(SUBSTR(TRIM((SELECT name FROM bots WHERE id = group_messages.bot_id)), 1, 60), '') END AS author,
        ${exportText} AS text, created_at AS createdAt FROM group_messages
        WHERE group_id = ? AND ${groupPresent} ORDER BY id LIMIT ?`)
    };
    let remainingMessages = maxMessages;
    let totalBytes = 0;
    const textByteLimit = 4 * 1024 * 1024;
    const snapshot: ProjectConversation[] = [];
    for (const { id, archived, ...source } of sources) {
      const messages = [];
      for (const row of readMessages[source.kind].iterate(id, remainingMessages + 1) as Iterable<ProjectConversationMessage>) {
        if (typeof row.text !== "string") throw limitError();
        totalBytes += Buffer.byteLength(row.text, "utf8");
        if (--remainingMessages < 0 || totalBytes > textByteLimit) throw limitError();
        const { author, ...message } = row;
        messages.push(author ? { ...message, author } : message);
      }
      snapshot.push({ ...source, archived: archived === 1, messages });
    }
    return snapshot;
  }

  function projectConversationFingerprints(projectPath: string, records: readonly { fingerprint: string }[]): Set<string> {
    const select = db.prepare("SELECT 1 FROM project_conversation_snapshots WHERE project_path = ? AND fingerprint = ?");
    return new Set(records.filter(({ fingerprint }) => select.get(projectPath, fingerprint)).map(({ fingerprint }) => fingerprint));
  }

  function storeProjectConversationSnapshots(projectPath: string, records: readonly {
    fingerprint: string; conversation: ProjectConversation;
  }[]): ProjectConversationImportResult {
    return db.transaction(() => {
      if (!projects.getProject(projectPath)) throw new Error("只能导入到已登记项目");
      const now = Date.now();
      const insert = db.prepare(`
        INSERT INTO project_conversation_snapshots
          (id, project_path, fingerprint, kind, title, created_at, updated_at, archived, message_count, messages_json, imported_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_path, fingerprint) DO NOTHING
      `);
      let added = 0;
      for (const { fingerprint, conversation } of records) {
        added += insert.run(`pc_${randomUUID()}`, projectPath, fingerprint, conversation.kind,
          conversation.title, conversation.createdAt, conversation.updatedAt, conversation.archived ? 1 : 0,
          conversation.messages.length, JSON.stringify(conversation.messages), now).changes;
      }
      return { added, skipped: records.length - added };
    }).immediate();
  }

  function listImportedProjectConversations(projectPath: string, limit: number, before?: number): ProjectConversationSummary[] {
    const where = before === undefined ? "project_path = ?" : "project_path = ? AND rowid < ?";
    const args = before === undefined ? [projectPath, limit] : [projectPath, before, limit];
    return (db.prepare(`${PROJECT_CONVERSATION_SELECT} FROM project_conversation_snapshots
      WHERE ${where} ORDER BY rowid DESC LIMIT ?`).all(...args) as StoredProjectConversation[])
      .map(({ archived, ...row }) => ({ ...row, archived: archived === 1 }));
  }

  function readImportedProjectConversation(projectPath: string, id: string): ProjectConversationSnapshot | undefined {
    const row = db.prepare(`${PROJECT_CONVERSATION_SELECT}, messages_json AS messagesJson
      FROM project_conversation_snapshots WHERE project_path = ? AND id = ?`).get(projectPath, id) as
      (StoredProjectConversation & { messagesJson: string }) | undefined;
    if (!row) return;
    const { archived, messagesJson, ...summary } = row;
    return { ...summary, archived: archived === 1, messages: JSON.parse(messagesJson) as ProjectConversationMessage[] };
  }

  function deleteImportedProjectConversation(projectPath: string, id: string): boolean {
    return db.prepare("DELETE FROM project_conversation_snapshots WHERE project_path = ? AND id = ?").run(projectPath, id).changes > 0;
  }

  return {
    listProjectActivity, readProjectConversationSources, projectConversationFingerprints, storeProjectConversationSnapshots,
    listImportedProjectConversations, readImportedProjectConversation, deleteImportedProjectConversation
  };
}
