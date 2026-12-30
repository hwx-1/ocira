import { defaultGroupThreadId } from "@myagent/protocol-sdk";
import type { GroupTaskStreamItem } from "../hooks/useCollab";
import type {
  GroupBoardTaskView, GroupMemberState, GroupMemberStatus, GroupMessageView, WorkerInfo, WorkerState
} from "./workspace-types";
import { isActiveGroupTask } from "./group-recovery";
import { GROUP_TEAM_STATUS } from "./group-team-progress";

export type WorkState = GroupBoardTaskView["status"] | GroupMemberState;
export interface WorkSignals {
  streams?: Readonly<Record<string, GroupTaskStreamItem>>;
  approvalTaskIds?: ReadonlySet<string>;
  statuses?: readonly GroupMemberStatus[];
}

export const workLabels: Record<WorkState, string> = {
  ...GROUP_TEAM_STATUS, open: "待认领", waiting_dependency: "等待前置任务", claimed: "已认领",
  revising: "修订中", approved: "已通过", pending_approval: "待审批", submitted: "待验收"
};

export function workTone(status: WorkState) {
  switch (status) {
    case "failed": case "interrupted": return "danger";
    case "waiting_input": case "awaiting_approval": case "pending_approval": case "submitted": return "attention";
    case "revising": case "running": return "live";
    case "completed": return "success";
    default: return "neutral";
  }
}

export function workPriority(status: WorkState) {
  switch (status) {
    case "waiting_input": case "awaiting_approval": case "pending_approval": case "submitted": return 0;
    case "running": case "revising": return 1;
    case "claimed": case "queued": case "approved": case "open": return 2;
    case "waiting_dependency": return 3;
    case "failed": case "interrupted": return 4;
    default: return 5;
  }
}

// Posting a task does not assign it to its author.
export const boardOwner = (task: GroupBoardTaskView) => task.claimedByBotId || task.assigneeBotId || null;
export const boardDependencies = (task: GroupBoardTaskView) => Array.from(new Set([
  ...(task.dependencyIds ?? []), ...(task.prerequisiteId ? [task.prerequisiteId] : [])
]));
export const boardClosed = (task: GroupBoardTaskView) => ["completed", "cancelled", "failed"].includes(task.status);

export function reportedPercent(value?: number) {
  return typeof value === "number" && value >= 0 && value <= 100 ? Math.round(value) : undefined;
}

export function shortUpdate(text?: string | null) {
  const line = text?.trim().split(/\r?\n/, 1)[0] ?? "";
  return line.replace(/^#{1,6}\s+/, "").replace(/[*\x60]/g, "").slice(0, 180);
}

export function reportPhase(phase: string) {
  return Object.hasOwn(workLabels, phase) ? workLabels[phase as WorkState] : phase;
}

// Only display a public step, never thinking chunks, partial tool arguments or a raw stream.
export function currentStep(stream?: GroupTaskStreamItem) {
  if (stream?.status !== "running") return "";
  const step = stream.steps?.find(item => item.status === "running")?.title;
  const phase = stream.phase?.trim();
  const readable = phase && !/^[a-z_.:-]+$/i.test(phase) ? phase : "";
  return shortUpdate(step || readable || stream.nodeTitle);
}

export function taskStepCount(stream?: GroupTaskStreamItem) {
  if (stream?.status !== "running" || !stream.steps?.length) return "";
  return stream.steps.filter(step => step.status === "completed").length + " / " + stream.steps.length + " 步";
}

export function workIndex(tasks: readonly GroupBoardTaskView[], signals: WorkSignals) {
  const byId = new Map(tasks.map(task => [task.id, task]));
  const states = new Map(signals.statuses?.filter(item => item.taskId).map(item => [item.taskId, item]));
  const owned = new Map<string, GroupBoardTaskView[]>();
  const activities = new Map<string, ReturnType<typeof activity>>();
  function activity(task: GroupBoardTaskView) {
    const id = task.taskId;
    const stream = id ? signals.streams?.[id] : undefined;
    const runtime = id ? states.get(id) : undefined;
    const live = runtime?.botId === boardOwner(task) ? runtime?.status : undefined;
    const last = task.progress?.at(-1);
    const active = ["running", "claimed", "queued", "revising"].includes(task.status);
    let state: WorkState = task.status;
    if (active && id) {
      if (signals.approvalTaskIds?.has(id) || live === "awaiting_approval") state = "awaiting_approval";
      else if (live === "waiting_input") state = "waiting_input";
      else if (task.status !== "revising" && (live === "running" || currentStep(stream))) state = "running";
    }
    const label = state === "claimed" && task.planSourceId ? "已派发" : workLabels[state];
    const progress = shortUpdate(last?.summary) || (last?.phase ? shortUpdate(reportPhase(last.phase)) : "");
    let detail = "";
    switch (state) {
      case "running": case "revising":
        detail = currentStep(stream) || progress || "等待步骤更新";
        break;
      case "waiting_dependency": {
        const deps = boardDependencies(task).map(key => byId.get(key)).filter(dep => dep?.status !== "completed");
        const blocked = deps.find(dep => dep?.status === "failed" || dep?.status === "cancelled");
        const names = deps.map(dep => dep?.title || "未找到的前置任务");
        detail = blocked ? blocked.title + " · " + workLabels[blocked.status] : names.join("、") || "等待调度";
        break;
      }
      case "failed": detail = shortUpdate(task.error || stream?.error) || "未返回失败原因"; break;
      case "cancelled": detail = task.error === "用户取消" ? "" : shortUpdate(task.error); break;
      case "completed": case "submitted": detail = shortUpdate(task.output) || progress; break;
      case "waiting_input": case "awaiting_approval": case "pending_approval":
        detail = currentStep(stream) || progress || shortUpdate(task.instruction);
        break;
      // A Bot can report progress before its live task stream is attached.
      // Use that public report without guessing whether the worker is still running.
      case "claimed": detail = shortUpdate(last?.summary) || shortUpdate(task.instruction); break;
      case "queued": case "open": case "approved": detail = shortUpdate(task.instruction); break;
    }
    const running = state === "running" || state === "revising";
    return { state, label, detail: detail === task.title ? "" : detail,
      percent: running ? reportedPercent(last?.percent) : undefined, steps: running ? taskStepCount(stream) : "" };
  }
  for (const task of tasks) {
    activities.set(task.id, activity(task));
    const owner = boardOwner(task);
    if (!owner) continue;
    if (!owned.has(owner)) owned.set(owner, []);
    owned.get(owner)!.push(task);
  }
  const get = (task: GroupBoardTaskView) => activities.get(task.id)!;
  const compare = (a: GroupBoardTaskView, b: GroupBoardTaskView) =>
    workPriority(get(a).state) - workPriority(get(b).state) || b.updatedAt - a.updatedAt;
  for (const assignments of owned.values()) assignments.sort(compare);
  return { byId, owned, get, compare };
}

export function filterThreadBoardTasks(
  tasks: readonly GroupBoardTaskView[],
  groupId: string,
  threadId?: string | null
): GroupBoardTaskView[] {
  const inGroup = tasks.filter(task => task.groupId === groupId);
  if (!threadId) return inGroup;
  const isDefault = threadId === defaultGroupThreadId(groupId);
  return inGroup.filter(task => {
    if (typeof task.planThreadId === "string" && task.planThreadId) {
      return task.planThreadId === threadId;
    }
    if (task.planSourceId != null) {
      // Explicit null means the plan row no longer exists (e.g. deleted thread); never leak it.
      // Undefined only happens with older daemons without thread metadata, which belong to the default thread.
      return task.planThreadId === undefined && isDefault;
    }
    return true;
  });
}

export function filterThreadWorkers(
  workers: readonly WorkerInfo[],
  groupId: string,
  threadId?: string | null
): WorkerInfo[] {
  const inGroup = workers.filter(worker => worker.groupId === groupId);
  if (!threadId) return inGroup;
  const isDefault = threadId === defaultGroupThreadId(groupId);
  return inGroup.filter(worker => worker.groupThreadId ? worker.groupThreadId === threadId : isDefault);
}

export function filterThreadStatuses(
  statuses: readonly GroupMemberStatus[],
  workers: readonly WorkerInfo[],
  groupId: string,
  threadId?: string | null
): GroupMemberStatus[] {
  if (!threadId) return [...statuses];
  const isDefault = threadId === defaultGroupThreadId(groupId);
  const workerThreadByTaskId = new Map<string, string>();
  for (const worker of workers) {
    if (worker.groupId === groupId && worker.taskId && worker.groupThreadId) {
      workerThreadByTaskId.set(worker.taskId, worker.groupThreadId);
    }
  }
  return statuses.filter(status => {
    const ownerThread = (status.taskId ? workerThreadByTaskId.get(status.taskId) : undefined) ?? status.threadId;
    return ownerThread ? ownerThread === threadId : isDefault;
  });
}

export interface GroupVisualScopeInput {
  groupId: string;
  threadId?: string | null;
  boardTasks: readonly GroupBoardTaskView[];
  statuses: readonly GroupMemberStatus[];
  workers: readonly WorkerInfo[];
  messages: readonly GroupMessageView[];
  currentPlanId?: number;
  approvalTaskIds?: ReadonlySet<string>;
}

/**
 * Scope collaboration views to the active conversation thread and its latest coordinator plan.
 * Unassigned members must not inherit stale failures or blocked steps from other conversations
 * or superseded historical plans, while still surfacing any genuinely live/active work.
 */
export function scopeGroupVisualWork({
  groupId, threadId, boardTasks, statuses, workers, messages, currentPlanId, approvalTaskIds
}: GroupVisualScopeInput) {
  const threadBoard = filterThreadBoardTasks(boardTasks, groupId, threadId);
  const threadWorkers = filterThreadWorkers(workers, groupId, threadId);
  const threadStatuses = filterThreadStatuses(statuses, workers, groupId, threadId);
  const threadMessages = messages.filter(msg =>
    msg.groupId === groupId && (!threadId || !msg.threadId || msg.threadId === threadId)
  );
  const latestPlanId = currentPlanId || threadBoard.reduce((max, task) => Math.max(max, task.planSourceId ?? 0), 0);
  if (!latestPlanId) {
    return { boardTasks: threadBoard, statuses: threadStatuses, workers: threadWorkers, messages: threadMessages };
  }

  const currentPlanSteps = threadBoard.filter(task => task.planSourceId === latestPlanId);
  const planStartAt = currentPlanSteps.length > 0
    ? Math.min(...currentPlanSteps.map(task => task.createdAt))
    : (threadMessages.find(msg => msg.id === latestPlanId)?.createdAt ?? 0);

  const isLiveBoardStep = (task: GroupBoardTaskView) =>
    ["claimed", "running", "queued", "revising", "submitted", "pending_approval"].includes(task.status) ||
    Boolean(task.taskId && approvalTaskIds?.has(task.taskId));

  const visibleBoardTasks: GroupBoardTaskView[] = [];
  const supersededTaskIds = new Set<string>();
  for (const task of threadBoard) {
    if (task.planSourceId != null) {
      if (task.planSourceId === latestPlanId || isLiveBoardStep(task)) visibleBoardTasks.push(task);
      else if (task.taskId) supersededTaskIds.add(task.taskId);
      continue;
    }
    if (!boardClosed(task) || !planStartAt || task.updatedAt >= planStartAt) {
      visibleBoardTasks.push(task);
    } else if (task.taskId) {
      supersededTaskIds.add(task.taskId);
    }
  }

  const visibleBoardTaskIds = new Set(visibleBoardTasks.flatMap(task => task.taskId ? [task.taskId] : []));
  const isSupersededTerminalTask = (taskId: string | null | undefined, state: GroupMemberState | WorkerState, updatedAt: number) => {
    if (!taskId) return false;
    if (visibleBoardTaskIds.has(taskId)) return false;
    if (state !== "released" && isActiveGroupTask(state)) return false;
    if (approvalTaskIds?.has(taskId)) return false;
    if (supersededTaskIds.has(taskId)) return true;
    return Boolean(planStartAt && updatedAt > 0 && updatedAt < planStartAt);
  };

  const visibleWorkers = threadWorkers.filter(worker =>
    !isSupersededTerminalTask(worker.taskId, worker.state, worker.updatedAt)
  );
  const visibleStatuses = threadStatuses.filter(status => {
    if (status.taskId) return !isSupersededTerminalTask(status.taskId, status.status, status.updatedAt);
    if (isActiveGroupTask(status.status)) return true;
    return !(planStartAt && status.updatedAt > 0 && status.updatedAt < planStartAt);
  });

  const keepTaskIds = new Set<string>([
    ...visibleBoardTaskIds,
    ...visibleWorkers.flatMap(worker => worker.taskId ? [worker.taskId] : []),
    ...visibleStatuses.flatMap(status => status.taskId ? [status.taskId] : [])
  ]);
  const visibleMessages = threadMessages.flatMap(msg => {
    if (msg.sender !== "system" || !msg.meta?.taskSessionBatch || !Array.isArray(msg.meta.dispatches)) return [msg];
    const beforePlan = msg.id < latestPlanId || (planStartAt > 0 && msg.createdAt > 0 && msg.createdAt < planStartAt);
    const dispatches = msg.meta.dispatches.filter(dispatch => {
      if (!dispatch.taskId) return false;
      if (supersededTaskIds.has(dispatch.taskId)) return false;
      return !beforePlan || keepTaskIds.has(dispatch.taskId);
    });
    if (dispatches.length === msg.meta.dispatches.length) return [msg];
    if (dispatches.length === 0) return [];
    const goals = Array.isArray(msg.meta.goals)
      ? msg.meta.dispatches.flatMap((dispatch, idx) => (dispatches.includes(dispatch) ? [msg.meta!.goals![idx]] : []))
      : undefined;
    return [{ ...msg, meta: { ...msg.meta, dispatches, ...(goals ? { goals } : {}) } }];
  });

  return { boardTasks: visibleBoardTasks, statuses: visibleStatuses, workers: visibleWorkers, messages: visibleMessages };
}
