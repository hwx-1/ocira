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
  /** Publish the edit only after the replacement transcript and replay boundary have committed. */
  function editTaskTurn(taskId: string, round: number, boundary: number, execution: TaskRoundExecution) {
    return db.transaction(() => {
      const prompt = execution.rawPrompt ?? execution.prompt;
      rewindTask(taskId, round, boundary, execution, round === 1 ? prompt : undefined);
      transcript.appendTaskTranscript({ taskId, round, role: "user", content: prompt });
      const task = tasks.getTask(taskId)!;
      const events: Record<string, unknown>[] = [];
      if (round === 1 && task.isolation === "worktree" && task.worktreePath && task.branchName && task.baseRef) {
        events.push({ type: "worktree.created", taskId, worktreePath: task.worktreePath, branch: task.branchName, baseRef: task.baseRef });
      }
      if (round > 1) events.push({ type: "task.follow_up", taskId, prompt, round, attachmentIds: execution.attachmentIds });
      events.push({ type: "task.turn_edited", taskId, round });
      return events.map(event => ({ event, seq: eventStore.appendTaskEvent(taskId, event) }));
    })();
  }

  /**
   * 编辑某一轮：删除该轮及之后的轮次、事件与对话记录，把任务回退到这一轮重新执行。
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
      const changed = db
        .prepare(
          "UPDATE tasks SET round = ?, status = 'queued', claimed_by = NULL, prompt = COALESCE(?, prompt), updated_at = ? WHERE id = ? AND status NOT IN ('running', 'queued')"
        )
        .run(round, prompt ?? null, Date.now(), id);
      if (!changed.changes) throw new Error("任务状态已变化，请刷新后再编辑");
      db.prepare("DELETE FROM task_rounds WHERE task_id = ? AND round >= ?").run(id, round);
      db.prepare("DELETE FROM task_checkpoints WHERE task_id = ? AND round >= ?").run(id, round);
      // Editing chat must never erase proof of an already executed Git operation.
      if (db.prepare("SELECT 1 FROM task_attempts WHERE task_id = ? AND status = 'running' AND intent IS NOT NULL").get(id)) {
        throw new Error("任务结算尚未完成，请先核对结果");
      }
      board.resetGroupBoardSubmission(id);
      db.prepare("DELETE FROM task_transcript WHERE task_id = ? AND round >= ?").run(id, round);
      db.prepare("DELETE FROM task_events WHERE task_id = ? AND seq >= ?").run(id, eventBoundarySeq);
      db.prepare("DELETE FROM task_followups WHERE task_id = ?").run(id);
      db.prepare("DELETE FROM task_vision WHERE task_id = ? AND round >= ?").run(id, round);
      db.prepare("DELETE FROM task_artifacts WHERE task_id = ? AND round >= ?").run(id, round);
      db
        .prepare("INSERT OR REPLACE INTO task_rounds (task_id, round, execution) VALUES (?, ?, ?)")
        .run(id, round, JSON.stringify(execution));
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

  return { editTaskTurn, rewindTask, queueTaskFollowUp };
}
