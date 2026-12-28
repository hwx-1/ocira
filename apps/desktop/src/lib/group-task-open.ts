import { groupTaskOutcome } from "./group-recovery";
import type {
  BotInfo,
  GroupInfo,
  GroupMemberState,
  GroupMemberStatus,
  GroupMessageView,
  TaskSummary,
  WorkerInfo,
  WorkerState
} from "./workspace-types";

function mapRuntimeStateToTaskStatus(state?: GroupMemberState | WorkerState | null): TaskSummary["status"] {
  switch (state) {
    case "queued":
      return "queued";
    case "running":
    case "awaiting_approval":
      return "running";
    case "waiting_input":
      return "waiting_input";
    case "failed":
      return "failed";
    case "cancelled":
      return "cancelled";
    case "interrupted":
      return "interrupted";
    case "completed":
    case "released":
    case "idle":
    default:
      return "completed";
  }
}

export interface GroupTaskSeedSource {
  workers: readonly WorkerInfo[];
  groups: readonly GroupInfo[];
  bots: readonly BotInfo[];
  activeGroupId?: string | null;
  groupStatuses?: Record<string, GroupMemberStatus[]>;
  groupMessages?: Record<string, GroupMessageView[]>;
  fallbackWorkspacePath?: string;
}

/**
 * 在 daemon 的 task.get / task.list(includeGroupTasks) 返回之前，
 * 利用群聊已有的 Worker / 成员状态 / 消息上下文构造零延迟占位 TaskSummary，
 * 避免点击「任务详情」瞬间闪屏到新建任务页。
 */
export function buildGroupTaskSeed(taskId: string, source: GroupTaskSeedSource): TaskSummary | undefined {
  const worker = source.workers.find((w) => w.taskId === taskId);

  let matchedGroupId: string | null = worker?.groupId ?? null;
  let matchedStatus: GroupMemberStatus | undefined;
  if (source.groupStatuses) {
    for (const [gid, list] of Object.entries(source.groupStatuses)) {
      const hit = list.find((s) => s.taskId === taskId);
      if (hit) {
        matchedStatus = hit;
        if (!matchedGroupId) matchedGroupId = gid;
        break;
      }
    }
  }

  let matchedMessage: GroupMessageView | undefined;
  if (source.groupMessages) {
    for (const [gid, list] of Object.entries(source.groupMessages)) {
      for (let i = list.length - 1; i >= 0; i--) {
        if (list[i].taskId === taskId) {
          matchedMessage = list[i];
          if (!matchedGroupId) matchedGroupId = list[i].groupId || gid;
          break;
        }
      }
      if (matchedMessage) break;
    }
  }

  if (!worker && !matchedStatus && !matchedMessage) return undefined;

  const groupId = matchedGroupId ?? source.activeGroupId ?? null;
  const group = groupId ? source.groups.find((g) => g.id === groupId) : undefined;
  const botId = worker?.botId ?? matchedStatus?.botId ?? matchedMessage?.botId ?? null;
  const bot = botId ? source.bots.find((b) => b.id === botId) : undefined;

  const now = Date.now();
  const prompt =
    matchedMessage?.content?.trim() ||
    (bot ? `${bot.name} 的群聊协作任务` : "群聊协作任务");
  const title = bot ? `${bot.name} · ${group?.name ?? "群聊任务"}` : group?.name ?? "群聊任务";
  // A released worker may have failed before its worktree was created.
  const receipt = matchedMessage?.kind === "result"
    ? groupTaskOutcome(matchedMessage.meta?.status) ?? (matchedMessage.meta?.error ? "failed" : undefined)
    : undefined;
  const state = matchedStatus?.status ?? (worker?.state === "released" ? receipt : worker?.state ?? receipt);

  return {
    id: taskId,
    prompt,
    title,
    workerId: worker?.id ?? null,
    groupId,
    botId,
    workspacePath: group?.projectPath ?? worker?.projectPath ?? source.fallbackWorkspacePath ?? "",
    status: mapRuntimeStateToTaskStatus(state),
    createdAt: worker?.createdAt ?? matchedMessage?.createdAt ?? now,
    updatedAt: worker?.updatedAt ?? matchedStatus?.updatedAt ?? matchedMessage?.createdAt ?? now,
    isolation: worker?.worktreePath ? "worktree" : group?.isolation ?? "local",
    worktreePath: worker?.worktreePath ?? null,
    branchName: worker?.branchName ?? null,
    worktreeState: worker?.worktreePath ? "active" : null,
    round: worker?.round ?? 1
  };
}

/** 同步更新非侧栏（群聊/归档）已打开任务的单条记录，未命中时保持原引用避免多余渲染。 */
export function patchExternalTask(
  prev: Record<string, TaskSummary>,
  taskId: string,
  updater: (task: TaskSummary) => TaskSummary
): Record<string, TaskSummary> {
  const cur = prev[taskId];
  if (!cur) return prev;
  const next = updater(cur);
  if (next === cur) return prev;
  return { ...prev, [taskId]: next };
}
