import React from "react";
import type { TaskSummary } from "../../lib/workspace-types";
import { useRepoChanges, type ChangesSource } from "../../lib/useRepoChanges";
import { ChangesWorkspace } from "./ChangesWorkspace";

interface TaskChangesViewProps {
  task: TaskSummary;
  onFollowUp: (taskId: string, prompt: string) => Promise<void>;
  onOpenFile?: (absolutePath: string) => void;
  onClose?: () => void;
  onApply?: () => void | Promise<void>;
  onDiscard?: () => void | Promise<void>;
  worktreeBusy?: "apply" | "discard" | null;
  worktreeMessage?: string | null;
  compact?: boolean;
  onExpand?: () => void;
  focusFileRequest?: { path: string; nonce: number } | null;
}

/** 任务代码变更的主区域宽屏模式：worktree 对比 baseRef；本地任务直接审阅工作区。 */
export function TaskChangesView(props: TaskChangesViewProps) {
  const { task } = props;
  const isWorktree = task.isolation === "worktree" && Boolean(task.worktreePath);
  const source: ChangesSource | null = isWorktree
    ? { kind: "worktree", cwd: task.worktreePath!, taskId: task.id, baseRef: task.baseRef ?? undefined }
    : task.workspacePath
      ? { kind: "local", cwd: task.workspacePath }
      : null;
  const controller = useRepoChanges(source, true);
  const running = task.status === "running" || task.status === "queued";

  return (
    <ChangesWorkspace
      controller={controller}
      source={source}
      connected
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
