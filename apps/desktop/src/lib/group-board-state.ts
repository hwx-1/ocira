import type { GroupBoardTaskView } from "./workspace-types";

/**
 * 任务板事件（group.board.updated）的增改合并：同 id 全量覆盖，新条目按 createdAt 插入，
 * 已有条目的相对顺序保持不变（与 group.board.list 的 ORDER BY created_at ASC 一致）。
 */
export function upsertBoardTask(
  tasks: readonly GroupBoardTaskView[],
  task: GroupBoardTaskView
): GroupBoardTaskView[] {
  return tasks.some((item) => item.id === task.id)
    ? tasks.map((item) => (item.id === task.id ? task : item))
    : [...tasks, task].sort((a, b) => a.createdAt - b.createdAt);
}

/** 待认领条数：群聊「任务板」标签角标与任务板面板「让 Bot 认领并开工」共用同一口径。 */
export function countOpenBoardTasks(tasks: readonly GroupBoardTaskView[]): number {
  return tasks.filter((task) => task.status === "open").length;
}

/**
 * 任务板事件先于全量快照到达（openGroup 的 group.board.list 仍在途或失败）时，事件无处可合并。
 * 这种情况需要补拉一次全量快照；从未打开过的群不补拉，避免为无关群拉数据。
 */
export function needsBoardResync(input: { opened: boolean; hasSnapshot: boolean }): boolean {
  return input.opened && !input.hasSnapshot;
}

/** 补拉去抖窗口：同一群在窗口内的多条事件只补拉一次。 */
export const BOARD_RESYNC_DELAY_MS = 300;
