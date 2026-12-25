import type Database from "better-sqlite3";

export interface TaskTranscriptEntry {
  id: number;
  taskId: string;
  round: number;
  role: "user" | "assistant";
  content: string;
  toolSummary?: string | null;
  status?: string | null;
  createdAt: number;
}

/** 每轮视觉模型产出的图片分析：持久化后供后续轮次继续引用 */
export interface TaskVisionEntry {
  round: number;
  summary: string;
  attachmentIds: string[];
}

export function createTranscriptRepository(db: Database.Database) {
  /** 结构化多轮对话记录（对标 Codex 线程消息历史，供续跑构建真实 user/assistant 消息） */
  function appendTaskTranscript(entry: {
    taskId: string;
    round: number;
    role: "user" | "assistant";
    content: string;
    toolSummary?: string | null;
    status?: string | null;
  }) {
    db
      .prepare(
        "INSERT INTO task_transcript (task_id, round, role, content, tool_summary, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
      )
      .run(
        entry.taskId,
        entry.round,
        entry.role,
        entry.content,
        entry.toolSummary ?? null,
        entry.status ?? null,
        Date.now()
      );
  }

  function listTaskTranscript(taskId: string): TaskTranscriptEntry[] {
    const rows = db
      .prepare(
        "SELECT id, task_id, round, role, content, tool_summary, status, created_at FROM task_transcript WHERE task_id = ? ORDER BY round ASC, id ASC"
      )
      .all(taskId) as Array<{
        id: number;
        task_id: string;
        round: number;
        role: "user" | "assistant";
        content: string;
        tool_summary: string | null;
        status: string | null;
        created_at: number;
      }>;
    return rows.map((row) => ({
      id: row.id,
      taskId: row.task_id,
      round: row.round,
      role: row.role,
      content: row.content,
      toolSummary: row.tool_summary,
      status: row.status,
      createdAt: row.created_at
    }));
  }

  /** 记录每轮图片分析，供后续轮次继续引用（同一轮重跑时覆盖） */
  function saveTaskVision(entry: { taskId: string; round: number; summary: string; attachmentIds: string[] }): void {
    db
      .prepare(
        `INSERT INTO task_vision (task_id, round, summary, attachment_ids, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(task_id, round) DO UPDATE SET summary = excluded.summary, attachment_ids = excluded.attachment_ids, created_at = excluded.created_at`
      )
      .run(entry.taskId, entry.round, entry.summary, JSON.stringify(entry.attachmentIds), Date.now());
  }

  function listTaskVision(taskId: string): TaskVisionEntry[] {
    const rows = db
      .prepare("SELECT round, summary, attachment_ids FROM task_vision WHERE task_id = ? ORDER BY round ASC")
      .all(taskId) as Array<{ round: number; summary: string; attachment_ids: string }>;
    return rows.map((row) => ({
      round: row.round,
      summary: row.summary,
      attachmentIds: JSON.parse(row.attachment_ids) as string[]
    }));
  }

  return { appendTaskTranscript, listTaskTranscript, saveTaskVision, listTaskVision };
}
