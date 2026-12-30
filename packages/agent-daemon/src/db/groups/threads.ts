import type Database from "better-sqlite3";
import { defaultGroupThreadId, simplifyTaskTitle, type GroupThreadInfo } from "@myagent/protocol-sdk";

const DEFAULT_THREAD_TITLE = "主对话";
const NEW_THREAD_TITLE = "新对话";

interface GroupThreadRaw {
  id: string;
  groupId: string;
  title: string;
  isDefault: number;
  messageCount: number;
  lastMessagePreview: string | null;
  lastMessageAt: number | null;
  createdAt: number;
  updatedAt: number;
}

function toThreadInfo(row: GroupThreadRaw): GroupThreadInfo {
  const preview = row.lastMessagePreview?.replace(/\s+/g, " ").trim().slice(0, 120);
  return {
    id: row.id,
    groupId: row.groupId,
    title: row.title,
    isDefault: row.isDefault === 1,
    messageCount: Number(row.messageCount ?? 0),
    ...(preview ? { lastMessagePreview: preview } : {}),
    ...(row.lastMessageAt ? { lastMessageAt: Number(row.lastMessageAt) } : {}),
    createdAt: Number(row.createdAt),
    updatedAt: Number(row.updatedAt)
  };
}

const THREAD_SELECT = `
  SELECT
    t.id,
    t.group_id AS groupId,
    t.title,
    t.is_default AS isDefault,
    t.created_at AS createdAt,
    t.updated_at AS updatedAt,
    (SELECT COUNT(*) FROM group_messages m
      WHERE m.group_id = t.group_id AND m.thread_id = t.id
        AND COALESCE(json_extract(m.meta, '$.editState'), '') NOT IN ('recalled', 'superseded')) AS messageCount,
    (SELECT CASE
        WHEN m.kind = 'result' AND json_type(m.meta, '$.result') = 'text' THEN json_extract(m.meta, '$.result')
        ELSE m.content
      END
      FROM group_messages m
      WHERE m.group_id = t.group_id AND m.thread_id = t.id
        AND m.kind IN ('text', 'result', 'gate', 'collab')
        AND COALESCE(json_extract(m.meta, '$.editState'), '') NOT IN ('recalled', 'superseded')
        AND TRIM(m.content) <> ''
      ORDER BY m.id DESC LIMIT 1) AS lastMessagePreview,
    (SELECT m.created_at FROM group_messages m
      WHERE m.group_id = t.group_id AND m.thread_id = t.id
        AND COALESCE(json_extract(m.meta, '$.editState'), '') NOT IN ('recalled', 'superseded')
      ORDER BY m.id DESC LIMIT 1) AS lastMessageAt
  FROM group_threads t
`;

export function createGroupThreadsRepository(db: Database.Database) {
  function ensureDefaultGroupThread(groupId: string): string {
    const id = defaultGroupThreadId(groupId);
    const group = db.prepare("SELECT created_at, updated_at FROM groups WHERE id = ?")
      .get(groupId) as { created_at: number; updated_at: number } | undefined;
    if (!group) throw new Error("群聊不存在");
    db.prepare(
      "INSERT OR IGNORE INTO group_threads (id, group_id, title, is_default, created_at, updated_at) VALUES (?, ?, ?, 1, ?, ?)"
    ).run(id, groupId, DEFAULT_THREAD_TITLE, group.created_at, group.updated_at);
    return id;
  }

  function resolveGroupThreadId(groupId: string, threadId?: string | null): string {
    const clean = typeof threadId === "string" ? threadId.trim() : "";
    if (!clean) return ensureDefaultGroupThread(groupId);
    if (clean === defaultGroupThreadId(groupId)) return ensureDefaultGroupThread(groupId);
    const exists = db.prepare("SELECT 1 FROM group_threads WHERE id = ? AND group_id = ?").get(clean, groupId);
    if (!exists) throw new Error("群对话不存在");
    return clean;
  }

  function getGroupThread(groupId: string, threadId: string): GroupThreadInfo | undefined {
    const row = db.prepare(`${THREAD_SELECT} WHERE t.group_id = ? AND t.id = ?`).get(groupId, threadId) as GroupThreadRaw | undefined;
    return row ? toThreadInfo(row) : undefined;
  }

  function listGroupThreads(groupId: string): GroupThreadInfo[] {
    ensureDefaultGroupThread(groupId);
    const rows = db.prepare(
      `${THREAD_SELECT} WHERE t.group_id = ? ORDER BY t.updated_at DESC, t.is_default DESC, t.created_at DESC`
    ).all(groupId) as GroupThreadRaw[];
    return rows.map(toThreadInfo);
  }

  function createGroupThread(input: { id: string; groupId: string; title?: string }): GroupThreadInfo {
    ensureDefaultGroupThread(input.groupId);
    const now = Date.now();
    const title = (input.title ?? "").trim().slice(0, 60) || NEW_THREAD_TITLE;
    db.transaction(() => {
      db.prepare(
        "INSERT INTO group_threads (id, group_id, title, is_default, created_at, updated_at) VALUES (?, ?, ?, 0, ?, ?)"
      ).run(input.id, input.groupId, title, now, now);
      db.prepare("UPDATE groups SET updated_at = ? WHERE id = ?").run(now, input.groupId);
    })();
    return getGroupThread(input.groupId, input.id)!;
  }

  function renameGroupThread(groupId: string, threadId: string, title: string): GroupThreadInfo | undefined {
    const clean = title.trim().slice(0, 60);
    if (!clean) throw new Error("对话标题不能为空");
    const now = Date.now();
    const res = db.prepare("UPDATE group_threads SET title = ?, updated_at = ? WHERE id = ? AND group_id = ?")
      .run(clean, now, threadId, groupId);
    if (res.changes === 0) return undefined;
    db.prepare("UPDATE groups SET updated_at = ? WHERE id = ?").run(now, groupId);
    return getGroupThread(groupId, threadId);
  }

  function maybeAutoTitleGroupThread(groupId: string, threadId: string, content: string): boolean {
    const row = db.prepare("SELECT title, is_default FROM group_threads WHERE id = ? AND group_id = ?")
      .get(threadId, groupId) as { title: string; is_default: number } | undefined;
    if (!row || row.is_default === 1 || row.title !== NEW_THREAD_TITLE) return false;
    const derived = simplifyTaskTitle(content).slice(0, 60);
    if (!derived || derived === NEW_THREAD_TITLE) return false;
    db.prepare("UPDATE group_threads SET title = ?, updated_at = ? WHERE id = ? AND group_id = ?")
      .run(derived, Date.now(), threadId, groupId);
    return true;
  }

  function deleteGroupThread(groupId: string, threadId: string): boolean {
    return db.transaction(() => {
      const row = db.prepare("SELECT is_default FROM group_threads WHERE id = ? AND group_id = ?")
        .get(threadId, groupId) as { is_default: number } | undefined;
      if (!row) return false;
      if (row.is_default === 1) throw new Error("默认主对话不能删除");
      db.prepare(`DELETE FROM group_board_tasks WHERE group_id = ? AND plan_source IS NOT NULL
        AND CAST(plan_source AS INTEGER) IN (SELECT source_id FROM group_plans WHERE group_id = ? AND thread_id = ?)`)
        .run(groupId, groupId, threadId);
      db.prepare("DELETE FROM group_messages WHERE group_id = ? AND thread_id = ?").run(groupId, threadId);
      db.prepare("DELETE FROM group_plans WHERE group_id = ? AND thread_id = ?").run(groupId, threadId);
      const deleted = db.prepare("DELETE FROM group_threads WHERE id = ? AND group_id = ?").run(threadId, groupId).changes > 0;
      if (deleted) db.prepare("UPDATE groups SET updated_at = ? WHERE id = ?").run(Date.now(), groupId);
      return deleted;
    })();
  }

  return {
    ensureDefaultGroupThread,
    resolveGroupThreadId,
    getGroupThread,
    listGroupThreads,
    createGroupThread,
    renameGroupThread,
    maybeAutoTitleGroupThread,
    deleteGroupThread
  };
}
