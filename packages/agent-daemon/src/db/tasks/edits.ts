import { simplifyTaskTitle } from "@myagent/protocol-sdk";
import { recordRewrite } from "../history-journal.js";
import type Database from "better-sqlite3";
import { type TaskRoundExecution, saveTaskRound } from "./rounds.js";
import type { createTranscriptRepository } from "./transcript.js";
import type { createTasksRepository } from "./tasks.js";
import type { createEventsRepository } from "./events.js";
import type { createBoardRepository } from "../groups/board.js";

export function createTaskEditsRepository(
  db: Database.Database,
  transcript: Pick<ReturnType<typeof createTranscriptRepository>, "appendTaskTranscript">,
  tasks: Pick<ReturnType<typeof createTasksRepository>, "getTask">,
  eventStore: Pick<ReturnType<typeof createEventsRepository>, "appendTaskEvent">,
  board: Pick<ReturnType<typeof createBoardRepository>, "resetGroupBoardSubmission">
) {
  // Edits and recalls invalidate exactly the same projections. A queued user
  // message may precede its own round's event boundary. Leave worktree records
  // and immutable audit evidence alone. The caller owns the transaction.
  function retireTaskSuffix(id: string, round: number, boundary: number, timestamp: number) {
    recordRewrite(db, id, round, boundary, true);
    db.prepare(`UPDATE task_events SET recalled_at = ? WHERE task_id = ? AND recalled_at IS NULL
      AND (seq >= ? OR (json_extract(event_json, '$.type') = 'task.follow_up_queued'
        AND json_extract(event_json, '$.followUpId') NOT IN (
          SELECT json_extract(event_json, '$.followUpId') FROM task_events
          WHERE task_id = ? AND seq < ? AND recalled_at IS NULL
            AND json_extract(event_json, '$.type') = 'task.follow_up'
            AND json_extract(event_json, '$.followUpId') IS NOT NULL)))
      AND json_extract(event_json, '$.type') NOT LIKE 'worktree.%'`).run(timestamp, id, boundary, id, boundary);
    for (const table of ["task_rounds", "task_checkpoints", "task_transcript", "task_vision", "task_artifacts"]) {
      db.prepare(`DELETE FROM ${table} WHERE task_id = ? AND round >= ?`).run(id, round);
    }
  }

  /** Publish the edit only after the replacement transcript and replay boundary have committed. */
  function editTaskTurn(taskId: string, round: number, boundary: number, execution: TaskRoundExecution) {
    return db.transaction(() => {
      const prompt = execution.rawPrompt ?? execution.prompt;
      rewindTask(taskId, round, boundary, execution, round === 1 ? prompt : undefined);
      transcript.appendTaskTranscript({ taskId, round, role: "user", content: prompt });
      const task = tasks.getTask(taskId)!;
      const events: Record<string, unknown>[] = [];
      if (round === 1 && task.isolation === "worktree" && task.worktreePath && task.branchName && task.baseRef &&
          !db.prepare(`SELECT 1 FROM task_events WHERE task_id=? AND recalled_at IS NULL
            AND json_extract(event_json,'$.type')='worktree.created' LIMIT 1`).get(taskId)) {
        events.push({ type: "worktree.created", taskId, worktreePath: task.worktreePath, branch: task.branchName, baseRef: task.baseRef });
      }
      if (round > 1) events.push({ type: "task.follow_up", taskId, prompt, round, attachmentIds: execution.attachmentIds });
      events.push({ type: "task.turn_edited", taskId, round });
      return events.map(event => ({ event, seq: eventStore.appendTaskEvent(taskId, event) }));
    })();
  }

  /**
   * 编辑某一轮：移出该轮及之后的轮次、对话事件与原文，把任务回退到这一轮重新执行。
   * `eventBoundarySeq` 是该轮起始事件的 seq（第 1 轮传 0）；第 1 轮同时更新任务原文。
   */
  function rewindTask(
    id: string,
    round: number,
    eventBoundarySeq: number,
    execution: TaskRoundExecution,
    prompt?: string
  ): void {
    db.transaction(() => {
      const old = tasks.getTask(id);
      if (!old || old.archivedAt != null || old.workerId || old.groupId || old.parentTaskId || old.untrustedEvent) {
        throw new Error("无法修改归档或协作任务");
      }
      if (db.prepare("SELECT 1 FROM task_followups WHERE task_id = ?").get(id)) {
        throw new Error("等待队列已变化，请刷新后重试");
      }
      const changed = db
        .prepare(
          "UPDATE tasks SET round = ?, status = 'queued', claimed_by = NULL, prompt = COALESCE(?, prompt), updated_at = ? WHERE id = ? AND status NOT IN ('running', 'queued')"
        )
        .run(round, prompt ?? null, Date.now(), id);
      if (!changed.changes) throw new Error("任务状态已变化，请刷新后再编辑");
      // Editing chat must never erase proof of an already executed Git operation.
      if (db.prepare("SELECT 1 FROM task_attempts WHERE task_id = ? AND status = 'running' AND intent IS NOT NULL").get(id)) {
        throw new Error("任务结算尚未完成，请先核对结果");
      }
      board.resetGroupBoardSubmission(id);
      retireTaskSuffix(id, round, eventBoundarySeq, Date.now());
      if (round === 1 && prompt !== undefined) {
        const auto = !old.title || old.title === simplifyTaskTitle(old.prompt);
        db.prepare("UPDATE tasks SET title = ?, attachment_ids = ? WHERE id = ?")
          .run(auto ? simplifyTaskTitle(prompt) || null : old.title,
            execution.attachmentIds.length ? JSON.stringify(execution.attachmentIds) : null, id);
      }
      saveTaskRound(db, id, round, execution);
    })();
  }

  /** Preserve operation receipts and immutable event payloads, but remove the recalled
   * range from every conversation projection. Round numbers are never reused by recall. */
  function recallTaskTurn(id: string, round: number, throughRound: number, boundary: number, last: TaskRoundExecution) {
    return db.transaction(() => {
      const timestamp = Date.now();
      // Stopping the target marks that attempt cancelled. Keep its receipt, but
      // project the terminal status of the surviving conversation in the list.
      // A historical input request is not an active gate and cannot be reopened.
      const previous = boundary > 0 ? db.prepare(`SELECT json_extract(event_json,'$.status') AS status
        FROM task_events WHERE task_id=? AND seq<? AND recalled_at IS NULL
        AND json_extract(event_json,'$.type')='task.finished' ORDER BY seq DESC LIMIT 1`)
        .get(id, boundary) as { status?: string } | undefined : undefined;
      const status = previous?.status;
      const restored = status === "completed" || status === "failed" || status === "cancelled" || status === "interrupted"
        ? status : null;
      const changed = db.prepare(`UPDATE tasks SET
        status = COALESCE(?, CASE WHEN status = 'waiting_input' THEN 'cancelled' ELSE status END),
        updated_at = ? WHERE id = ? AND round = ? AND archived_at IS NULL AND status NOT IN ('running','queued')
        AND NOT EXISTS (SELECT 1 FROM task_attempts WHERE task_id = ? AND status = 'running')
        AND NOT EXISTS (SELECT 1 FROM task_followups WHERE task_id = ?)`)
        .run(restored, timestamp, id, throughRound, id, id);
      if (!changed.changes) throw new Error("任务或等待队列已变化，请刷新后重试");
      if (round === 1) {
        db.prepare("UPDATE tasks SET prompt = '', title = NULL, attachment_ids = NULL WHERE id = ?").run(id);
      }
      retireTaskSuffix(id, round, boundary, timestamp);
      // Retain routing preferences only, without injected history, raw input or attachment references.
      saveTaskRound(db, id, throughRound, {
        prompt: "", attachmentIds: [], modelChoice: last.modelChoice, modelSelection: last.modelSelection,
        disableDocumentOutput: last.disableDocumentOutput
      });
      const event = { type: "task.round_recalled", taskId: id, round, throughRound, timestamp };
      return { event, seq: eventStore.appendTaskEvent(id, event) };
    })();
  }

  function queueTaskFollowUp(id: string, previousRound: number, execution: TaskRoundExecution): number {
    return db.transaction(() => {
      const changed = db.prepare(
        "UPDATE tasks SET round = round + 1, status = 'queued', claimed_by = NULL, updated_at = ? WHERE id = ? AND round = ? AND status NOT IN ('running', 'queued')"
      ).run(Date.now(), id, previousRound);
      if (!changed.changes) throw new Error("任务状态已变化，请刷新后续跑");
      board.resetGroupBoardSubmission(id);
      const round = previousRound + 1;
      saveTaskRound(db, id, round, execution);
      return round;
    })();
  }

  return { editTaskTurn, recallTaskTurn, rewindTask, queueTaskFollowUp };
}
