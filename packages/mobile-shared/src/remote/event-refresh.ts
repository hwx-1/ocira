/** 高频事件不触发全量快照拉取（画面帧、结构化输出流）。 */
export const HIGH_FREQUENCY_EVENT_TYPES = [
  "dag.node_update",
  "pty.stdout",
  "worker.output",
  "terminal.output"
] as const;

/**
 * 判断宿主事件是否需要对任务/项目/审批等列表做一次全量补拉。
 * 项目增删（project.added / project.removed）必须刷新，否则新登记的项目不会出现在项目列表里。
 */
export function refreshesSnapshots(type: string): boolean {
  if ((HIGH_FREQUENCY_EVENT_TYPES as readonly string[]).includes(type)) return false;
  return type === "plan.review_required" ||
    type === "plan.review_resolved" ||
    type.startsWith("task.") ||
    type === "bot.run.updated" ||
    type.startsWith("approval.") ||
    type.startsWith("worktree.") ||
    type.startsWith("job.") ||
    type.startsWith("plan.review_") ||
    type.startsWith("project.") ||
    type === "remote.rows_changed";
}
