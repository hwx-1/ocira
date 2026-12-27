import { TaskTurnTarget } from "@myagent/protocol-sdk";
import { historySync } from "../../system/history-sync.js";
import { daemonDb } from "../../db/sqlite.js";

/** Both rewind paths use the same guard. Call again after any asynchronous
 * preparation and immediately before committing. Progress frames do not
 * invalidate an editor, but replacing the same numbered turn always does. */
export function requireTaskTurn(params: Record<string, unknown>) {
  const stale = "对话已更新，请刷新后重试";
  const parsed = TaskTurnTarget.safeParse(params);
  if (!parsed.success) throw new Error(stale);
  const { taskId, round, expectedRound, lastSeq } = parsed.data;
  const task = daemonDb.getTask(taskId);
  if (!task || task.archivedAt != null) throw new Error("任务不存在或已归档");
  if (!historySync.canUseTask(task.id, task.createdAt) || (task.botId && !daemonDb.botVisibleToAccount(task.botId))) {
    throw new Error("当前账号不能修改这段对话");
  }
  if (task.workerId || task.groupId || task.parentTaskId || task.untrustedEvent) {
    throw new Error("协作任务和外部指令不能改写，请在来源会话补充要求");
  }
  if (round > task.round || expectedRound !== task.round || daemonDb.taskRewrittenSince(taskId, lastSeq)) {
    throw new Error(stale);
  }
  if (daemonDb.countQueuedFollowUps(taskId)) throw new Error("请先处理等待中的追问，再修改对话");
  const boundary = round === 1 ? 0 : daemonDb.followUpBoundary(taskId, round);
  const previous = daemonDb.getTaskRound(taskId, round);
  const last = daemonDb.getTaskRound(taskId, task.round);
  if (boundary === undefined || lastSeq < boundary || !previous?.prompt || !last) throw new Error(stale);
  return { task, taskId, round, boundary, previous, last };
}

/** Revalidate the original user target in the same SQLite transaction as
 * the rewrite. Collaboration, history revisions and queue state can change while awaiting a model route. */
export function commitTaskTurn<T>(
  params: Record<string, unknown>, boundary: number,
  write: (current: ReturnType<typeof requireTaskTurn>) => T
): T {
  return daemonDb.transaction(() => {
    const current = requireTaskTurn(params);
    if (current.boundary !== boundary) throw new Error("对话已更新，请刷新后重试");
    return write(current);
  });
}
