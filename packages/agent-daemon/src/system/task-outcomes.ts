import { daemonDb as db, type TaskRow, type WorkerRow } from "../db/sqlite.js";
import { persistBotOutcome } from "./bot-runtime.js";
import type { TaskInput } from "@myagent/protocol-sdk";

export type TaskOutcome = Exclude<TaskRow["status"], "running" | "queued">;
export type TaskEvent = Record<string, unknown>;
type RunOutcome = Exclude<TaskOutcome, "waiting_input">;

/** Never advance a node now owned by a different worker. The scheduler runs only after COMMIT. */
export function persistRunOutcome(worker: WorkerRow, status: RunOutcome, opts: { unverifiable?: boolean; detail?: string } = {}) {
  if (!worker.run_task_id) return;
  const node = db.getRunTask(worker.run_task_id);
  if (!node || node.status !== "dispatched" || node.worker_id !== worker.id || node.task_id !== worker.task_id) return;
  if (status === "completed") {
    const result = opts.detail ?? (worker.task_id ? db.getLatestTaskOutput(worker.task_id) : null);
    db.updateRunTask(node.id, { status, result: result?.slice(-6_000) ?? null, note: null });
  } else if (status === "cancelled") {
    db.updateRunTask(node.id, { status: "failed", note: "worker 被取消（不自动重试）" });
  } else if (node.contract_json && opts.detail) {
    db.updateRunTask(node.id, { status: "failed", attempts: node.attempts + 1,
      note: opts.detail.split("\n")[0].slice(0, 180) + "（草稿已保留）" });
  } else if (opts.unverifiable || status === "interrupted") {
    db.updateRunTask(node.id, { status: "failed", note: "unverifiable：未确认执行结果，未自动重跑。请核对工作树与执行记录。" });
  } else {
    const summary = opts.detail ? opts.detail.split("\n")[0].slice(0, 180) : undefined;
    db.updateRunTask(node.id, { status: "failed", attempts: node.attempts + 1,
      note: summary ? `${summary}（未自动重跑）` : "执行失败，未自动重跑。请先检查执行记录与已有副作用，再决定是否重试。" });
  }
  return db.getRunTask(node.id);
}

function persistWorker(task: TaskRow, instructionId: number | null, status: TaskOutcome,
  unverifiable: boolean, notifications: TaskEvent[], error?: string) {
  const worker = task.workerId ? db.getWorker(task.workerId) : undefined;
  if (!worker || worker.task_id !== task.id) return;
  const current = instructionId == null ? undefined : db.getWorkerInstruction(instructionId);
  if (current?.state === "overridden") return;
  let mailbox;
  if (current?.state === "running" && current.worker_id === worker.id) {
    const state = status === "waiting_input" || status === "completed" ? "done" : status === "cancelled" ? "cancelled" : "failed";
    db.markWorkerInstruction(current.id, { state, finishedAt: Date.now() });
    notifications.push({ type: "worker.instruction_finished", workerId: worker.id, instructionId: current.id, status: state, round: task.round });
    const requestId = `worker_done:${current.id}`;
    if (status !== "waiting_input" && !db.findMailboxByRequestId(requestId, "coordinator")) {
      const label = status === "completed" ? "完成" : status === "cancelled" ? "已取消" : status === "interrupted" ? "已中断" : "失败";
      mailbox = db.appendMailboxMessage({ workerId: worker.id, to: "coordinator", type: "worker_done",
        subject: `worker ${worker.id} 第 ${task.round} 轮${label}`, body: `指令：${current.prompt.slice(0, 200)}`, requestId });
    }
  }
  if (unverifiable || status === "interrupted") db.setWorkerFlags(worker.id, { paused: true });
  const runTask = status === "waiting_input" ? undefined : persistRunOutcome(worker, status, { unverifiable, detail: status === "completed" ? undefined : error });
  return { mailbox, runTask };
}

export function boardFor(task: TaskRow) {
  if (!task.groupId || !task.botId) return;
  const row = db.findGroupBoardTaskByTaskId(task.id);
  // 派活落板的条目会因决策门/审批被改成 pending_approval / approved / revising，
  // 它仍绑定着这条 task，worker 结束时必须还能找到它并回写终态。
  if (row?.groupId === task.groupId && row.claimedByBotId === task.botId &&
      ["claimed", "submitted", "running", "pending_approval", "approved", "revising"].includes(row.status)) return row;
}

export function groupDelivery(board: ReturnType<typeof boardFor>, text?: string) {
  const submitted = board?.status === "submitted" ? board.output?.trim() : undefined;
  // DAG rows survive edits and round changes. Only this round's response may substitute for a submission.
  return submitted || text?.trim().slice(-6_000) || undefined;
}

function persistGroup(task: TaskRow, status: TaskOutcome, error: string | undefined, notifications: TaskEvent[], text?: string) {
  const { groupId, groupThreadId: threadId, botId, id: taskId } = task;
  if (!groupId || !botId || !db.getGroup(groupId)) return;
  const waiting = status === "waiting_input";
  const board = boardFor(task);
  const latest = text?.trim() || (!board && db.getLatestTaskOutput(taskId)?.trim()) || undefined;
  const result = status === "completed" ? groupDelivery(board, latest) : undefined;
  const labels = { completed: "任务完成", failed: "任务失败", cancelled: "任务已取消", interrupted: "任务已中断", waiting_input: "等待你的回答" };
  const detail = error || (status === "failed" ? board?.error || latest?.slice(-600) : undefined);
  const content = waiting ? latest || labels[status] : detail ? labels[status] + "：" + detail.split("\n")[0].slice(0, 160) : labels[status];
  const message = db.appendGroupMessage({ groupId, threadId, sender: "bot", botId, taskId, kind: waiting ? "progress" : "result",
    content, meta: { status, ...(result && { result }), ...(detail && { error: detail }) } });
  notifications.push(
    { type: "group.member_status", groupId, threadId: message.threadId, botId, taskId, status },
    { type: "group.message", groupId, threadId: message.threadId, message }
  );
  if (!board) return;
  if (waiting) return db.resetGroupBoardSubmission(taskId);
  const settled = db.finishGroupBoardTask(board.id, status === "interrupted" ? "failed" : status, result ?? null,
    status === "completed" ? null : detail ?? labels[status]);
  if (settled) {
    const message = db.appendGroupMessage({
      groupId, threadId, sender: "bot", botId, taskId, kind: "board",
      content: `${status === "completed" ? "完成任务" : "任务未完成"}：${settled.title}`,
      meta: { boardTaskId: settled.id, boardAction: settled.status, boardTitle: settled.title,
        result: settled.output, error: settled.error }
    });
    notifications.push({ type: "group.message", groupId, threadId: message.threadId, message });
  }
  return settled;
}

/** All database projections share the receipt transaction. The caller owns network and UI notifications. */
export function persistOutcome(task: TaskRow, instructionId: number | null, status: TaskOutcome,
  options: { error?: string; input?: TaskInput; unverifiable?: boolean; continueNext?: boolean; transcript?: { content: string } }) {
  const notifications: TaskEvent[] = [];
  const worker = persistWorker(task, instructionId, status, !!options.unverifiable, notifications, options.error);
  const board = options.continueNext
    ? (task.groupId ? db.resetGroupBoardSubmission(task.id) : undefined)
    : persistGroup(task, status, options.error, notifications, options.transcript?.content);
  const children = board && ["completed", "failed", "cancelled"].includes(board.status)
    ? db.resolveGroupBoardDependencies(board.groupId) : [];
  for (const child of children) {
    const groupId = child.groupId;
    const message = db.appendGroupMessage({
      groupId, threadId: task.groupThreadId, sender: "system", botId: null, taskId: null, kind: "board",
      content: child.error ? `${child.title}：${child.error}` : `前置任务已完成，等待认领：${child.title}`,
      meta: { boardTaskId: child.id, boardTitle: child.title, boardAction: child.status === "open" ? "published" : "failed" }
    });
    notifications.push({ type: "group.message", groupId, threadId: message.threadId, message });
  }
  const botRunId = options.continueNext ? undefined : persistBotOutcome(task.id, status, notifications, {
    result: status === "waiting_input"
      ? options.input?.sections.flatMap(s => s.questions.map(q => q.question)).join("\n")
      : board?.output || options.transcript?.content,
    error: options.error
  });
  return { notifications, worker, board, children, botRunId };
}
