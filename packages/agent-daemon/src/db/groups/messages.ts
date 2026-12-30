import type Database from "better-sqlite3";
import type { GroupPlan } from "./plans.js";
import { normalizeGroupMessageMedia, type AttachmentInfo, type GroupImageRecognition, parseGroupCommand, COMMAND_CONFLICT, RpcError, defaultGroupThreadId, type GroupSendResult } from "@myagent/protocol-sdk";
import { TASK_SELECT, type TaskRow } from "../tasks/records.js";
import type { createGroupThreadsRepository } from "./threads.js";

export interface GroupMessageRow {
  attachments?: AttachmentInfo[];
  images?: string[];
  id: number;
  groupId: string;
  threadId: string;
  sender: "user" | "bot" | "system";
  botId: string | null;
  kind: "text" | "progress" | "result" | "approval" | "board" | "collab" | "gate";
  content: string;
  taskId: string | null;
  meta: Record<string, unknown> | null;
  createdAt: number;
}

function projectMedia(meta?: Record<string, unknown> | null) {
  const { attachments, images } = normalizeGroupMessageMedia({ meta });
  return { ...(attachments.length && { attachments }), ...(images.length && { images }) };
}

export function createGroupMessagesRepository(
  db: Database.Database,
  threads?: Pick<ReturnType<typeof createGroupThreadsRepository>, "resolveGroupThreadId">
) {
  function resolveThread(groupId: string, threadId?: string | null): string {
    if (threads) return threads.resolveGroupThreadId(groupId, threadId);
    const clean = typeof threadId === "string" ? threadId.trim() : "";
    return clean || defaultGroupThreadId(groupId);
  }

  function appendGroupMessage(row: {
    groupId: string;
    threadId?: string | null;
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
    const threadId = resolveThread(row.groupId, row.threadId);
    const res = db
      .prepare("INSERT INTO group_messages (group_id, thread_id, sender, bot_id, kind, content, task_id, meta, created_at, request_id, author_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(row.groupId, threadId, row.sender, row.botId, row.kind, row.content, row.taskId, row.meta ? JSON.stringify(row.meta) : null, now, row.requestId ?? null, row.authorId ?? null);
    db.prepare("UPDATE group_threads SET updated_at = ? WHERE id = ? AND group_id = ?").run(now, threadId, row.groupId);
    db.prepare("UPDATE groups SET updated_at = ? WHERE id = ?").run(now, row.groupId);
    return {
      id: Number(res.lastInsertRowid),
      groupId: row.groupId,
      threadId,
      sender: row.sender,
      botId: row.botId,
      kind: row.kind,
      content: row.content,
      taskId: row.taskId,
      ...projectMedia(row.meta),
      meta: row.meta ?? null,
      createdAt: now
    };
  }

  /** 收到请求先写消息占位，派发结果随后补齐。崩溃窗口内的重放也绝不再次派发。 */
  function replayGroupSend(groupId: string, requestId: string, hash: string): GroupSendResult | undefined {
    const row = db.prepare("SELECT id, thread_id AS threadId, meta, send_result FROM group_messages WHERE group_id = ? AND request_id = ?")
      .get(groupId, requestId) as { id: number; threadId: string | null; meta: string; send_result: string | null } | undefined;
    if (!row) return undefined;
    const meta = JSON.parse(row.meta);
    if (meta.requestHash !== hash) throw new RpcError(COMMAND_CONFLICT, "同一 requestId 不能用于不同的群消息", { requestId });
    if (meta.imageRecognition?.status === "failed") throw new Error(meta.imageRecognition.error.message);
    const result = row.send_result ? JSON.parse(row.send_result) : {
      groupId, threadId: row.threadId ?? defaultGroupThreadId(groupId), messageId: row.id, mode: meta.mode, intent: meta.intent, dispatches: [], dispatchUnknown: true
    };
    return { ...result, duplicated: true };
  }

  function getGroupMessageThreadId(groupId: string, messageId: number): string | undefined {
    const row = db.prepare("SELECT thread_id AS threadId FROM group_messages WHERE group_id = ? AND id = ?")
      .get(groupId, messageId) as { threadId: string | null } | undefined;
    if (!row) return undefined;
    return row.threadId ?? defaultGroupThreadId(groupId);
  }

  function hasNewerGroupInstruction(groupId: string, source: number, threadId?: string | null) {
    const scopedThreadId = threadId?.trim() || getGroupMessageThreadId(groupId, source) || defaultGroupThreadId(groupId);
    return Boolean(db.prepare(`SELECT 1 FROM group_messages WHERE group_id=? AND COALESCE(thread_id, 'gth_' || group_id)=? AND id>? AND sender='user'
      AND coalesce(json_extract(meta,'$.discussionOnly'),0)=0
      AND coalesce(json_extract(meta,'$.intent'),'') <> 'progress' AND coalesce(json_extract(meta,'$.editState'),'') <> 'recalled' LIMIT 1`).get(groupId, scopedThreadId, source));
  }

  /** Subsequent user turns may introduce a new objective. Never read a Bot answer to
   * determine the plan state. The transition cursor bounds this lookup to the current pause. */
  function subsequentGroupRequests(plan: GroupPlan, beforeId: number) {
    const rows = db.prepare(`SELECT id AS messageId,author_id AS authorId,substr(content,1,513) AS content,
        json_extract(meta,'$.planCommand') AS command FROM group_messages
      WHERE group_id=? AND thread_id=? AND id>? AND id<? AND sender='user'
      AND coalesce(json_extract(meta,'$.discussionOnly'),0)=0
      AND coalesce(json_extract(meta,'$.intent'),'') <> 'progress'
      AND coalesce(json_extract(meta,'$.editState'),'') <> 'recalled'
      AND coalesce(json_extract(meta,'$.planCommand'),'') NOT IN ('start','resume','pause','cancel','progress')
      ORDER BY id DESC LIMIT 32`).all(plan.groupId, plan.threadId, plan.lastMessageId, beforeId) as
        { messageId: number; authorId: string | null; content: string; command: string | null }[];
    return rows.filter(row => row.command || !["start", "resume"].includes(parseGroupCommand(row.content).kind));
  }

  function recordGroupVision(groupId: string, id: number, recognition: GroupImageRecognition) {
    const result = db.prepare(`UPDATE group_messages SET meta=json_set(meta,'$.imageRecognition',json(?))
      WHERE group_id=? AND id=? AND sender='user' AND json_extract(meta,'$.imageRecognition') IS NULL`)
      .run(JSON.stringify(recognition), groupId, id);
    if (!result.changes) throw new Error("群图片消息已失效");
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

  function getGroupMessages(groupId: string, limit = 300, viewer?: { owner?: string }, threadId?: string | null): GroupMessageRow[] {
    const scopedThreadId = resolveThread(groupId, threadId);
    const rows = db.prepare(`SELECT id, group_id AS groupId, COALESCE(thread_id, 'gth_' || group_id) AS threadId, sender, bot_id AS botId, kind, content, task_id AS taskId,
      meta, created_at AS createdAt, author_id AS author FROM group_messages
      WHERE group_id = ? AND COALESCE(thread_id, 'gth_' || group_id) = ? ORDER BY id DESC LIMIT ?`)
      .all(groupId, scopedThreadId, limit) as (Omit<GroupMessageRow, "meta"> & { meta: string | null; author: string | null })[];
    return rows.reverse().map(({ author, meta: raw, ...row }) => {
      const meta = raw ? JSON.parse(raw) as Record<string, unknown> : null;
      if (viewer && meta?.editState === "discussion" && (!author || author !== viewer.owner)) meta.editState = "readonly";
      return { ...row, meta, ...projectMedia(meta) };
    });
  }

  /** A later discussion receipt supersedes a finished task on reconnect.
   * Select only the latest receipt per Bot, without reading answer bodies. */
  function latestGroupDiscussions(groupId: string) {
    const rows = db.prepare(`SELECT bot_id AS botId, COALESCE(thread_id, 'gth_' || group_id) AS threadId, created_at AS updatedAt,
        (sender = 'system' OR json_extract(meta, '$.incomplete') = 1) AS failed
      FROM group_messages WHERE id IN (
        SELECT MAX(id) FROM group_messages
        WHERE group_id = ? AND bot_id IS NOT NULL AND kind = 'text' AND task_id IS NULL
          AND json_valid(meta) AND json_extract(meta, '$.mode') = 'chat'
          AND (sender = 'bot' OR (sender = 'system' AND json_type(meta, '$.error') = 'text'))
        GROUP BY bot_id
      )`).all(groupId) as Array<{ botId: string; threadId: string; updatedAt: number; failed: number | null }>;
    return new Map(rows.map(row => [row.botId, row]));
  }

  /** 群内某机器人最近一次派发任务（成员状态计算的事实来源） */
  function latestGroupTask(groupId: string, botId: string): TaskRow | undefined {
    return db
      .prepare(`${TASK_SELECT} WHERE group_id = ? AND bot_id = ? ORDER BY created_at DESC LIMIT 1`)
      .get(groupId, botId) as TaskRow | undefined;
  }

  return {
    recordGroupVision, appendGroupMessage, getGroupMessageThreadId, hasNewerGroupInstruction, subsequentGroupRequests, replayGroupSend, saveGroupSendResult, hasDiscussionDispatch, getGroupMessages,
    latestGroupTask, latestGroupDiscussions
  };
}
