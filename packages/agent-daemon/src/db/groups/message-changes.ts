import type Database from "better-sqlite3";
import type { GroupChange } from "@myagent/protocol-sdk";
import type { GroupMessageRow } from "./messages.js";

type Raw = Omit<GroupMessageRow, "meta"> & { meta: string | null; author: string | null };
const columns = "id, group_id AS groupId, COALESCE(thread_id, 'gth_' || group_id) AS threadId, sender, bot_id AS botId, kind, content, task_id AS taskId, meta, created_at AS createdAt, author_id AS author";
function decode({ meta, author: _author, ...row }: Raw): GroupMessageRow {
  return { ...row, meta: meta ? JSON.parse(meta) : null };
}

/** A group is a graph, not a linear chat suffix. Only direct, non-executing
 * replies belong to the source. Keep IDs, send receipts and request hashes
 * stable so that replay after an edit cannot start another dispatch. */
export function createGroupChangesRepository(db: Database.Database) {
  function changeGroupMessage(change: GroupChange, owner: string) {
    const { groupId, messageId, revision } = change;
    return db.transaction(() => {
      const raw = db.prepare(`SELECT ${columns} FROM group_messages WHERE group_id=? AND id=?`)
        .get(groupId, messageId) as Raw | undefined;
      if (!owner || !raw || raw.author !== owner || raw.sender !== "user" || raw.kind !== "text" || raw.taskId) {
        throw new Error("只能修改当前账号本人发送的讨论");
      }
      const source = decode(raw);
      const meta = source.meta;
      if (meta?.revision !== revision || meta.editState === "recalled") throw new Error("消息已更新，请刷新后重试");
      if (meta.mode !== "chat" || meta.intent !== "discussion" || meta.editState !== "discussion") {
        throw new Error("执行指令或计划不能改写，请补充说明");
      }
      const replies = (db.prepare(`SELECT ${columns} FROM group_messages WHERE group_id=? AND id>?
        AND json_extract(meta,'$.replyToId')=?`).all(groupId, messageId, messageId) as Raw[]).map(decode);
      if (replies.some(row => row.kind !== "text" || row.taskId || row.sender === "user" ||
          row.meta?.mode !== "chat" || row.meta?.taskSessionBatch || row.meta?.dispatches)) {
        throw new Error("消息已关联任务，请保留原指令");
      }
      const affected = JSON.stringify([messageId, ...replies.map(row => row.id)]);
      const linked = db.prepare(`WITH affected AS (SELECT value AS id FROM json_each(@affected))
        SELECT 1 FROM group_messages WHERE group_id=@groupId AND
          (json_extract(meta,'$.sourceMessageId') IN affected OR json_extract(meta,'$.replyTo.id') IN affected)
        UNION ALL SELECT 1 FROM group_handoffs h,json_each(h.entries) e
          WHERE h.group_id=@groupId AND json_extract(e.value,'$.sourceMessageId') IN affected
        UNION ALL SELECT 1 FROM group_plans WHERE group_id=@groupId AND source_id IN affected
        UNION ALL SELECT 1 FROM group_board_tasks WHERE group_id=@groupId AND
          (CAST(plan_source AS INTEGER) IN affected OR json_extract(proposal,'$.sourceMessageId') IN affected)
        LIMIT 1`).get({ affected, groupId });
      if (linked) throw new Error("这段讨论已被引用、交接或派发，请用引用回复补充更正");
      const now = Date.now();
      const updated = change.action === "recall"
        ? { ...source, content: "", meta: { requestHash: meta.requestHash, revision: revision + 1, editState: "recalled" } }
        : { ...source, content: change.content, meta: { ...meta, revision: revision + 1, editedAt: now } };
      const changes = [updated, ...replies.map(row => ({
        ...row, content: "", meta: { editState: "superseded", revision: Number(row.meta?.revision ?? 1) + 1 }
      }))];
      const write = db.prepare("UPDATE group_messages SET content=?, meta=? WHERE group_id=? AND id=?");
      for (const row of changes) {
        if (write.run(row.content, JSON.stringify(row.meta), groupId, row.id).changes !== 1) throw new Error("消息已更新");
      }
      db.prepare("UPDATE groups SET updated_at=? WHERE id=?").run(now, groupId);
      return changes;
    })();
  }
  return { changeGroupMessage };
}
