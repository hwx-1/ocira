import type { GroupMemberState, GroupMemberStatus, WorkerInfo } from "./workspace-types";
import type { GroupChatStreamItem, GroupTaskStreamItem } from "../hooks/useCollab";
import { isActiveGroupTask } from "./group-recovery";

export const GROUP_TEAM_STATUS: Record<GroupMemberState, string> = {
  idle: "空闲", queued: "排队中", running: "执行中", awaiting_approval: "待审批",
  waiting_input: "等待回答", completed: "已完成", failed: "失败", cancelled: "已取消", interrupted: "已中断"
};

export function deriveTeamProgress<T extends { id: string; enabled: boolean }>(
  bots: readonly T[], statuses: readonly GroupMemberStatus[], workers: readonly WorkerInfo[],
  discussion: readonly GroupChatStreamItem[], taskStreams: Readonly<Record<string, GroupTaskStreamItem>>
) {
  const states = new Map(statuses.map((status) => [status.botId, status]));
  const speaking = new Set(discussion.map((stream) => stream.botId));
  return bots.map((bot) => {
    const state = states.get(bot.id);
    const ownWorkers = workers.filter((worker) => worker.botId === bot.id);
    const liveWorker = ownWorkers
      .filter((worker) => ["queued", "running", "awaiting_approval", "waiting_input"].includes(worker.state))
      .sort((a, b) => Number(b.state === "awaiting_approval") - Number(a.state === "awaiting_approval") ||
        Number(b.state === "waiting_input") - Number(a.state === "waiting_input") ||
        Number(b.state === "running") - Number(a.state === "running") || b.updatedAt - a.updatedAt)[0];
    const replying = speaking.has(bot.id);
    const discussionOnly = replying && !liveWorker && !(state?.taskId && isActiveGroupTask(state.status));
    const taskId = discussionOnly ? null : liveWorker ? liveWorker.taskId : state?.taskId;
    const worker = liveWorker ?? ownWorkers.find((item) => item.taskId && item.taskId === taskId);
    const stream = taskId ? taskStreams[taskId] : undefined;
    const status: GroupMemberState = discussionOnly ? "running"
      : liveWorker && liveWorker.state !== "released" ? liveWorker.state : state?.status ?? "idle";
    const steps = stream?.steps ?? [];
    const done = steps.filter((step) => step.status === "completed").length;
    const active = !discussionOnly && isActiveGroupTask(status);
    const label = active ? GROUP_TEAM_STATUS[status] : replying ? "讨论回复中" :
      status === "idle" && !bot.enabled ? "已暂停" : GROUP_TEAM_STATUS[status];
    return {
      bot, worker, status, replying, active, label, steps: steps.length, done,
      phase: status === "running" ? stream?.phase || stream?.nodeTitle : undefined
    };
  });
}

export function summarizeTeam(rows: readonly { status: GroupMemberState; replying: boolean }[]) {
  return rows.reduce((totals, row) => {
    if (row.status === "awaiting_approval" || row.status === "waiting_input") totals.attention++;
    else if (row.replying || row.status === "running" || row.status === "queued") totals.running++;
    else if (row.status === "completed") totals.done++;
    else if (row.status === "failed" || row.status === "interrupted") totals.failed++;
    return totals;
  }, { running: 0, attention: 0, done: 0, failed: 0 });
}

/** The team overview is group-wide. A composer can only steer workers in its own conversation. */
export function runningThreadMembers(statuses: readonly GroupMemberStatus[], workers: readonly WorkerInfo[], threadId: string | null) {
  const ids = new Set<string>();
  const tasks = new Map(workers.flatMap(w => w.taskId ? [[w.taskId, w] as const] : []));
  for (const worker of workers) {
    if (worker.groupThreadId && worker.groupThreadId !== threadId) continue;
    if (worker.botId && (worker.state === "running" || worker.state === "queued")) ids.add(worker.botId);
  }
  for (const status of statuses) {
    if (status.status !== "running" && status.status !== "queued") continue;
    const worker = status.taskId ? tasks.get(status.taskId) : undefined;
    const owner = worker?.groupThreadId ?? status.threadId;
    if (owner && owner !== threadId) continue;
    if (worker && ["completed", "failed", "cancelled", "released"].includes(worker.state)) continue;
    // Chat responses use the stream roster. They cannot receive task instructions.
    if (status.taskId) ids.add(status.botId);
  }
  return [...ids];
}
