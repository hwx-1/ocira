import React from "react";
import type { TaskSummary } from "../../lib/workspace-types";
import { useRepoChanges, type ChangesSource } from "../../lib/useRepoChanges";
import { ChangesWorkspace } from "./ChangesWorkspace";

interface TaskChangesViewProps {
  task: TaskSummary;
  /** 可选：来自实时事件的工作树路径兜底，避免 worktree 任务刚创建时回落到主工作区 */
  worktreePathOverride?: string | null;
  baseRefOverride?: string | null;
  onFollowUp: (taskId: string, prompt: string) => Promise<void>;
  onOpenFile?: (absolutePath: string) => void;
  onClose?: () => void;
  onApply?: () => void | Promise<void>;
  onDiscard?: () => void | Promise<void>;
  worktreeBusy?: "apply" | "discard" | null;
  worktreeMessage?: string | null;
  compact?: boolean;
  active?: boolean;
  connected?: boolean;
  onExpand?: () => void;
  focusFileRequest?: { path: string; nonce: number } | null;
}

/** 任务代码变更的主区域宽屏模式：worktree 对比 baseRef；本地任务直接审阅工作区。 */
export function TaskChangesView(props: TaskChangesViewProps) {
  const { task } = props;
  const effectiveWorktreePath = props.worktreePathOverride || task.worktreePath;
  const effectiveBaseRef = props.baseRefOverride || task.baseRef || undefined;
  const isWorktree = task.isolation === "worktree";
  const source: ChangesSource | null = isWorktree
    ? (effectiveWorktreePath && effectiveBaseRef ? { kind: "worktree", cwd: effectiveWorktreePath, taskId: task.id, baseRef: effectiveBaseRef } : null)
    : task.workspacePath
      ? { kind: "local", cwd: task.workspacePath, taskId: task.id }
      : null;
  const controller = useRepoChanges(source, props.active !== false && props.connected !== false);
  const running = task.status === "running" || task.status === "queued";

  return (
    <ChangesWorkspace
      controller={controller}
      source={source}
      connected={props.connected !== false}
      reviewOnly={isWorktree || running || !!task.parentTaskId || !!task.groupId}
      noSourceMessage={isWorktree ? "等待任务工作树与对比基线就绪。" : undefined}
      tasks={[task]}
      selectedTaskId={task.id}
      reviewTaskId={task.id}
      onFollowUp={props.onFollowUp}
      onOpenFile={props.onOpenFile}
      onClose={props.onClose}
      compact={props.compact}
      onExpand={props.onExpand}
      focusFileRequest={props.focusFileRequest}
      worktree={isWorktree ? {
        running,
        state: task.worktreeState,
        branch: task.branchName,
        baseRef: task.baseRef,
        onApply: props.onApply,
        onDiscard: props.onDiscard,
        busy: props.worktreeBusy,
        message: props.worktreeMessage
      } : undefined}
    />
  );
}
