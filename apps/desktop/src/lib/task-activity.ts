import type { TaskSummary } from "./workspace-types";

type TaskStatus = TaskSummary["status"];

/** 会话「最近活跃」时间：优先取最后一次活动（续跑 / 状态变更 / 结束），缺失时回落到创建时间 */
export function taskActivityTime(task: Pick<TaskSummary, "createdAt" | "updatedAt">): number {
  const updated = Number(task.updatedAt ?? 0);
  const created = Number(task.createdAt ?? 0);
  return updated > created ? updated : created;
}

/** 侧栏转圈态：排队中 / 执行中 */
export function isActiveTaskStatus(status: TaskStatus): boolean {
  return status === "running" || status === "queued";
}

/**
 * 会话列表按最近活跃倒序：7 小时前创建的会话里再发一条消息（续跑），
 * 活跃时间被刷新，会话会自动排回最前面。
 * 活跃时间相同时用创建时间兜底，保证顺序稳定。
 */
export function sortTasksByActivity<T extends Pick<TaskSummary, "createdAt" | "updatedAt">>(tasks: readonly T[]): T[] {
  return [...tasks].sort(
    (a, b) =>
      taskActivityTime(b) - taskActivityTime(a) || Number(b.createdAt ?? 0) - Number(a.createdAt ?? 0)
  );
}

/** 侧栏未读蓝点的推导状态：上一拍各任务状态 + 当前未读集合 */
export interface TaskUnreadState {
  statuses: Map<string, TaskStatus>;
  unread: Set<string>;
}

export function emptyTaskUnreadState(): TaskUnreadState {
  return { statuses: new Map(), unread: new Set() };
}

/**
 * 未读蓝点推导（纯函数，无变化时返回原对象避免无谓重渲染）：
 * - 任务从「排队 / 执行中」（侧栏一直在转圈）转为结束时，若用户当时不在这个会话，
 *   记一个未读；
 * - 用户进入该会话即视为已读（viewingTaskId）；
 * - 任务重新跑起来 / 被归档删除时，蓝点自动清掉。
 */
export function syncTaskUnread(params: {
  prev: TaskUnreadState;
  tasks: readonly Pick<TaskSummary, "id" | "status">[];
  /** 用户当前正在查看的会话 id（仅任务视图）；null 表示不在任何会话里 */
  viewingTaskId: string | null;
}): TaskUnreadState {
  const { prev, tasks, viewingTaskId } = params;
  const statuses = new Map<string, TaskStatus>();
  const unread = new Set(prev.unread);
  let changed = false;

  for (const task of tasks) {
    statuses.set(task.id, task.status);
    const before = prev.statuses.get(task.id);
    const ended = Boolean(before) && isActiveTaskStatus(before as TaskStatus) && !isActiveTaskStatus(task.status);
    if (ended && task.id !== viewingTaskId && !unread.has(task.id)) {
      unread.add(task.id);
      changed = true;
    }
    // 会话重新跑起来：旧的蓝点已经过期
    if (isActiveTaskStatus(task.status) && unread.delete(task.id)) changed = true;
  }

  // 归档 / 删除的任务：清理状态与蓝点
  for (const id of [...unread]) {
    if (!statuses.has(id)) {
      unread.delete(id);
      changed = true;
    }
  }

  // 用户打开会话即已读
  if (viewingTaskId && unread.delete(viewingTaskId)) changed = true;

  if (statuses.size !== prev.statuses.size) {
    changed = true;
  } else if (!changed) {
    for (const [id, status] of statuses) {
      if (prev.statuses.get(id) !== status) {
        changed = true;
        break;
      }
    }
  }

  if (!changed) return prev;
  return { statuses, unread };
}
