import { excerptHandoff, formatDependencyHandoffs } from "../dependency-handoff.js";
import { type BoardTaskStatus, type BoardTaskProgress, type BoardTaskRecord, TERMINAL_TASK_STATES } from "./contracts.js";
import { SwarmState, notifyWaiters, findClaimant } from "./state.js";
import { finishTask } from "./lifecycle.js";

export async function waitTasks(state: SwarmState, params: {
  taskIds?: string[];
  publisherAgentId?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  requireClaimant?: boolean;
}): Promise<{
  completed: boolean;
  timedOut: boolean;
  tasks: Array<{
    id: string;
    title: string;
    status: BoardTaskStatus;
    claimedByName?: string;
    progress: BoardTaskProgress[];
    output?: string;
    outputTruncated?: boolean;
    totalOutputChars?: number;
    readHandoffHint?: string;
    handoff?: string;
    error?: string;
  }>;
}> {
  const publishingTaskId = params.publisherAgentId ? state.agents.get(params.publisherAgentId)?.currentTaskId : undefined;
  const belongsToPublisher = (task: BoardTaskRecord) =>
    params.publisherAgentId === undefined ||
    (params.publisherAgentId === task.publisherAgentId && publishingTaskId === task.publisherBoardTaskId);
  const targets = params.taskIds?.length
    ? [...new Set(params.taskIds)].map((id) => {
        const task = state.tasks.get(id);
        if (!task || !belongsToPublisher(task)) throw new Error("只能等待当前主控发布的子任务");
        return task;
      })
    : Array.from(state.tasks.values()).filter(belongsToPublisher);

  if (params.requireClaimant) {
    // A finished sender cannot create more workers. Fail impossible assignments immediately;
    // a busy matching worker can still pick up the task when it becomes free.
    for (const task of targets) {
      if (task.status === "open" && !findClaimant(state, task, true)) {
        finishTask(state, task, "failed", "没有符合要求的临时 Agent 可认领");
      }
    }
    state.dispatch();
    notifyWaiters(state);
  }

  const isDone = () => state.destroyed || Boolean(params.signal?.aborted) ||
    targets.every((task) => TERMINAL_TASK_STATES.has(task.status));

  let timedOut = false;
  if (!isDone()) {
    const timeoutMs = Math.max(1_000, Math.min(params.timeoutMs ?? 180_000, 300_000));
    await new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        state.waiters.delete(check);
        params.signal?.removeEventListener("abort", finish);
        resolve();
      };
      const check = () => {
        if (isDone()) finish();
      };
      const timer = setTimeout(() => {
        timedOut = true;
        finish();
      }, timeoutMs);
      state.waiters.add(check);
      params.signal?.addEventListener("abort", finish, { once: true });
      check();
    });
  }

  const summary = targets
    .map((t) => {
      const rawOutput = t.status === "completed" ? (t.deliverable ?? t.output ?? "") : undefined;
      const truncated = rawOutput !== undefined && rawOutput.length > 2200;
      const totalChars = truncated ? Array.from(rawOutput).length : undefined;
      return {
        id: t.id,
        title: t.title,
        status: t.status,
        claimedByName: t.claimedByName,
        progress: t.progress.slice(-6).map((entry) => ({ ...entry })),
        output: rawOutput !== undefined ? excerptHandoff(rawOutput, 2200) : undefined,
        ...(truncated ? {
          outputTruncated: true,
          totalOutputChars: totalChars,
          readHandoffHint: `该子任务输出已节选（共 ${totalChars} 字符），如需逐项明细请调用 agent_readHandoff({ dependencyId: "${t.id}", offset: 0, limit: 6000 }) 读取完整内容。`
        } : {}),
        handoff: t.status === "completed" && t.receipts?.length ? formatDependencyHandoffs([{
          id: t.id, title: t.title, receipts: t.receipts
        }]).split("\n节点结论（仅供参考）：", 1)[0] : undefined,
        error: t.error
      };
    });

  return {
    completed: summary.every((t) => TERMINAL_TASK_STATES.has(t.status)),
    timedOut,
    tasks: summary
  };
}
