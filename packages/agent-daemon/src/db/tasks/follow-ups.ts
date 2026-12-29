import type Database from "better-sqlite3";
import { MAX_TASK_ATTACHMENTS, type TaskModelChoice } from "@myagent/protocol-sdk";
import type { TaskModelSelection } from "../../orchestrator/dag-engine.js";
import type { TaskRoundExecution } from "./rounds.js";
import type { createTranscriptRepository } from "./transcript.js";

export interface QueuedFollowUp {
  /** Internal only. Do not expose expanded prompts in user messages or queue RPCs. */
  context?: Pick<TaskRoundExecution, "desktopOwner" | "skillIds" | "summonedBotId" | "sandboxMode" | "autoWorkflow"> & { botPrompt?: string; skillPrompt?: string; disableDocumentOutput?: boolean; modelSelection?: TaskModelSelection;
    /** Local desktop only. Not derived from prompts or from client-supplied options. */
    guidanceOwner?: string };
  lastError?: string;
  id: number;
  taskId: string;
  prompt: string;
  expertId?: string;
  attachmentIds: string[];
  modelChoice?: TaskModelChoice;
  createdAt: number;
}

interface FollowUpRow {
  last_error: string | null;
  prompt_context: string | null;
  id: number;
  task_id: string;
  prompt: string;
  expert_id: string | null;
  attachment_ids: string;
  model_choice: string | null;
  created_at: number;
}

export function createFollowUpsRepository(
  db: Database.Database,
  transcript: Pick<ReturnType<typeof createTranscriptRepository>, "appendTaskTranscript">
) {
  function followUpRow(row: FollowUpRow): QueuedFollowUp {
    return {
      context: row.prompt_context ? JSON.parse(row.prompt_context) : undefined,
      ...(row.last_error && { lastError: row.last_error }),
      id: row.id,
      taskId: row.task_id,
      prompt: row.prompt,
      expertId: row.expert_id ?? undefined,
      attachmentIds: JSON.parse(row.attachment_ids) as string[],
      modelChoice: row.model_choice ? (JSON.parse(row.model_choice) as TaskModelChoice) : undefined,
      createdAt: row.created_at
    };
  }

  /** 入队一条追问，返回队列记录（id 供移动端编辑 / 删除 / 置顶） */
  function enqueueFollowUp(taskId: string, input: Omit<QueuedFollowUp, "id" | "taskId" | "createdAt">): QueuedFollowUp {
    const result = db.prepare(
      "INSERT INTO task_followups (task_id, prompt, prompt_context, expert_id, attachment_ids, model_choice, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)"
    ).run(
      taskId,
      input.prompt,
      input.context ? JSON.stringify(input.context) : null,
      input.expertId ?? null,
      JSON.stringify(input.attachmentIds ?? []),
      input.modelChoice ? JSON.stringify(input.modelChoice) : null,
      Date.now()
    );
    return getQueuedFollowUp(taskId, Number(result.lastInsertRowid))!;
  }

  function countQueuedFollowUps(taskId: string): number {
    const row = db.prepare("SELECT COUNT(*) AS n FROM task_followups WHERE task_id = ?").get(taskId) as { n: number };
    return row.n;
  }

  /** 取出并删除最早的一条排队追问 */
  function shiftQueuedFollowUp(taskId: string): QueuedFollowUp | undefined {
    const row = db.prepare(
      "SELECT id, task_id, last_error, prompt, prompt_context, expert_id, attachment_ids, model_choice, created_at FROM task_followups WHERE task_id = ? ORDER BY COALESCE(sort_order, id) ASC, id ASC LIMIT 1"
    ).get(taskId) as FollowUpRow | undefined;
    if (!row) return undefined;
    db.prepare("DELETE FROM task_followups WHERE id = ?").run(row.id);
    return followUpRow(row);
  }

  function clearQueuedFollowUps(taskId: string) {
    db.prepare("DELETE FROM task_followups WHERE task_id = ?").run(taskId);
  }

  function listQueuedFollowUps(taskId: string): QueuedFollowUp[] {
    const rows = db
      .prepare("SELECT id, task_id, last_error, prompt, prompt_context, expert_id, attachment_ids, model_choice, created_at FROM task_followups WHERE task_id = ? ORDER BY COALESCE(sort_order, id) ASC, id ASC")
      .all(taskId) as FollowUpRow[];
    return rows.map((row) => followUpRow(row));
  }

  function getQueuedFollowUp(taskId: string, id: number): QueuedFollowUp | undefined {
    const row = db
      .prepare("SELECT id, task_id, last_error, prompt, prompt_context, expert_id, attachment_ids, model_choice, created_at FROM task_followups WHERE task_id = ? AND id = ?")
      .get(taskId, id) as FollowUpRow | undefined;
    return row ? followUpRow(row) : undefined;
  }

  function markQueuedFollowUpFailed(taskId: string, id: number, error: string) {
    db.prepare("UPDATE task_followups SET last_error = ? WHERE task_id = ? AND id = ?").run(error, taskId, id);
  }

  function updateQueuedFollowUp(taskId: string, id: number, prompt: string): boolean {
    return db
      .prepare("UPDATE task_followups SET prompt = ? WHERE task_id = ? AND id = ?")
      .run(prompt, taskId, id).changes > 0;
  }

  /** Persist only instructions that are still queued. A failed write leaves the queue intact. */
  function consumeSteering(taskId: string, round: number, ids: number[]) {
    return db.transaction(() => {
      const consumed: Array<{ followUpId: number; prompt: string }> = [];
      for (const followUpId of ids) {
        const item = getQueuedFollowUp(taskId, followUpId);
        if (!item || !deleteQueuedFollowUp(taskId, followUpId)) continue;
        transcript.appendTaskTranscript({ taskId, round, role: "user", content: item.prompt });
        consumed.push({ followUpId, prompt: item.prompt });
      }
      return consumed;
    })();
  }

  function deleteQueuedFollowUp(taskId: string, id: number): boolean {
    return db.prepare("DELETE FROM task_followups WHERE task_id = ? AND id = ?").run(taskId, id).changes > 0;
  }

  /** 将当前任务的所有排队追问合并为一条（保留最新元数据），便于「一键发送」时让 AI 一次性处理最新消息队列 */
  function collapseQueuedFollowUps(taskId: string): QueuedFollowUp | undefined {
    return db.transaction(() => {
      const items = listQueuedFollowUps(taskId);
      if (items.length <= 1) return items[0];
      const latest = items[items.length - 1];
      // Never let the last local message upgrade an earlier remote, Bot, or differently owned prompt.
      const context = latest.context && { ...latest.context };
      if (context && items.some(item => item.context?.guidanceOwner !== context.guidanceOwner)) {
        delete context.guidanceOwner;
      }
      if (context && items.some(item => item.context?.desktopOwner !== context.guidanceOwner)) {
        delete context.desktopOwner;
      }
      const mergedPrompt = items.map((item) => item.prompt.trim()).filter(Boolean).join("\n\n");
      const mergedAttachments = [...new Set(items.flatMap((item) => item.attachmentIds ?? []))];
      if (mergedAttachments.length > MAX_TASK_ATTACHMENTS) {
        throw new Error(`合并后超过 ${MAX_TASK_ATTACHMENTS} 个附件，请逐条发送`);
      }
      db.prepare("DELETE FROM task_followups WHERE task_id = ?").run(taskId);
      return enqueueFollowUp(taskId, {
        prompt: mergedPrompt,
        context,
        expertId: latest.expertId,
        attachmentIds: mergedAttachments,
        modelChoice: latest.modelChoice
      });
    })();
  }

  /** 移到队首：重排独立 sort_order，不改自增 id、不影响已取出的历史记录 */
  function prioritizeQueuedFollowUp(taskId: string, id: number): boolean {
    return db.transaction(() => {
      const items = listQueuedFollowUps(taskId);
      const index = items.findIndex((item) => item.id === id);
      if (index < 0) return false;
      if (index === 0) return true;
      const reordered = [items[index], ...items.slice(0, index), ...items.slice(index + 1)];
      const update = db.prepare("UPDATE task_followups SET sort_order = ? WHERE task_id = ? AND id = ?");
      reordered.forEach((item, position) => update.run(position + 1, taskId, item.id));
      return true;
    })();
  }

  return {
    enqueueFollowUp, countQueuedFollowUps, shiftQueuedFollowUp, clearQueuedFollowUps,
    listQueuedFollowUps, getQueuedFollowUp, updateQueuedFollowUp, markQueuedFollowUpFailed, consumeSteering, deleteQueuedFollowUp,
    collapseQueuedFollowUps, prioritizeQueuedFollowUp
  };
}
