import type Database from "better-sqlite3";
import { COMMAND_CONFLICT, RpcError, type GroupSendResult } from "@myagent/protocol-sdk";
import { TASK_SELECT, type TaskRow } from "../tasks/records.js";

export interface GroupMessageRow {
  id: number;
  groupId: string;
  sender: "user" | "bot" | "system";
  botId: string | null;
  kind: "text" | "progress" | "result" | "approval" | "board" | "collab" | "gate";
  content: string;
  taskId: string | null;
  meta: Record<string, unknown> | null;
  createdAt: number;
}

export function createGroupMessagesRepository(db: Database.Database) {
  function appendGroupMessage(row: {
    groupId: string;
    requestId?: string;
    authorId?: string;
    sender: "user" | "bot" | "system";
    botId: string | null;
    kind: "text" | "progress" | "result" | "approval" | "board" | "collab" | "gate";
    content: string;
    taskId: string | null;
    meta?: Record<string, unknown> | null;
  }): GroupMessageRow {
    const now = Date.now();
    const res = db
      .prepare("INSERT INTO group_messages (group_id, sender, bot_id, kind, content, task_id, meta, created_at, request_id, author_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.groupId, row.sender, row.botId, row.kind, row.content, row.taskId, row.meta ? JSON.stringify(row.meta) : null, now, row.requestId ?? null, row.authorId ?? null);
    db.prepare("UPDATE groups SET updated_at = ? WHERE id = ?").run(now, row.groupId);
    return {
      id: Number(res.lastInsertRowid),
      groupId: row.groupId,
      sender: row.sender,
      botId: row.botId,
      kind: row.kind,
      content: row.content,
      taskId: row.taskId,
      meta: row.meta ?? null,
      createdAt: now
    };
  }

  /** 收到请求先写消息占位，派发结果随后补齐。崩溃窗口内的重放也绝不再次派发。 */
  function replayGroupSend(groupId: string, requestId: string, hash: string): GroupSendResult | undefined {
    const row = db.prepare("SELECT id, meta, send_result FROM group_messages WHERE group_id = ? AND request_id = ?")
      .get(groupId, requestId) as { id: number; meta: string; send_result: string | null } | undefined;
    if (!row) return undefined;
    const meta = JSON.parse(row.meta);
    if (meta.requestHash !== hash) throw new RpcError(COMMAND_CONFLICT, "同一 requestId 不能用于不同的群消息", { requestId });
    const result = row.send_result ? JSON.parse(row.send_result) : {
      groupId, messageId: row.id, mode: meta.mode, intent: meta.intent, dispatches: [], dispatchUnknown: true
    };
    return { ...result, duplicated: true };
  }

  function hasNewerGroupInstruction(groupId: string, source: number) {
    return Boolean(db.prepare(`SELECT 1 FROM group_messages WHERE group_id=? AND id>? AND sender='user'
      AND coalesce(json_extract(meta,'$.discussionOnly'),0)=0
      AND coalesce(json_extract(meta,'$.intent'),'') <> 'progress' AND coalesce(json_extract(meta,'$.editState'),'') <> 'recalled' LIMIT 1`).get(groupId, source));
  }

  function saveGroupSendResult(result: GroupSendResult) {
    db.prepare("UPDATE group_messages SET send_result = ? WHERE id = ? AND group_id = ? AND send_result IS NULL")
      .run(JSON.stringify(result), result.messageId, result.groupId);
  }

  function hasDiscussionDispatch(groupId: string, sourceMessageId: number): boolean {
    return Boolean(db.prepare(`SELECT 1 FROM group_messages
      WHERE group_id = ? AND id > ? AND sender = 'system' AND json_valid(meta)
      AND json_extract(meta, '$.autoDispatchFromChat') = 1
      AND json_extract(meta, '$.sourceMessageId') = ? LIMIT 1`).get(groupId, sourceMessageId, sourceMessageId));
  }

  function getGroupMessages(groupId: string, limit = 300, viewer?: { owner?: string }): GroupMessageRow[] {
    const rows = db.prepare(`SELECT id, group_id AS groupId, sender, bot_id AS botId, kind, content, task_id AS taskId,
      meta, created_at AS createdAt, author_id AS author FROM group_messages WHERE group_id = ? ORDER BY id DESC LIMIT ?`)
      .all(groupId, limit) as (Omit<GroupMessageRow, "meta"> & { meta: string | null; author: string | null })[];
    return rows.reverse().map(({ author, meta: raw, ...row }) => {
      const meta = raw ? JSON.parse(raw) as Record<string, unknown> : null;
      if (viewer && meta?.editState === "discussion" && (!author || author !== viewer.owner)) meta.editState = "readonly";
      return { ...row, meta };
    });
  }

  /** A later discussion receipt supersedes a finished task on reconnect.
   * Select only the latest receipt per Bot, without reading answer bodies. */
  function latestGroupDiscussions(groupId: string) {
    const rows = db.prepare(`SELECT bot_id AS botId, created_at AS updatedAt,
        (sender = 'system' OR json_extract(meta, '$.incomplete') = 1) AS failed
      FROM group_messages WHERE id IN (
        SELECT MAX(id) FROM group_messages
        WHERE group_id = ? AND bot_id IS NOT NULL AND kind = 'text' AND task_id IS NULL
          AND json_valid(meta) AND json_extract(meta, '$.mode') = 'chat'
          AND (sender = 'bot' OR (sender = 'system' AND json_type(meta, '$.error') = 'text'))
        GROUP BY bot_id
      )`).all(groupId) as Array<{ botId: string; updatedAt: number; failed: number | null }>;
    return new Map(rows.map(row => [row.botId, row]));
  }

  /** 群内某机器人最近一次派发任务（成员状态计算的事实来源） */
  function latestGroupTask(groupId: string, botId: string): TaskRow | undefined {
    return db
      .prepare(`${TASK_SELECT} WHERE group_id = ? AND bot_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(groupId, botId) as TaskRow | undefined;
  }

  return {
    appendGroupMessage, hasNewerGroupInstruction, replayGroupSend, saveGroupSendResult, hasDiscussionDispatch, getGroupMessages,
    latestGroupTask, latestGroupDiscussions
  };
}
