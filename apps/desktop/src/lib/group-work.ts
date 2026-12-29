import type { GroupTaskStreamItem } from "../hooks/useCollab";
import type { GroupBoardTaskView, GroupMemberState, GroupMemberStatus } from "./workspace-types";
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
    const progress = shortUpdate(last?.summary || last?.phase);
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
      case "queued": case "claimed": case "open": case "approved": detail = shortUpdate(task.instruction); break;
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
