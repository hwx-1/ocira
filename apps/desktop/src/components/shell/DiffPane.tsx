import React from "react";
import type { TaskSummary } from "../../lib/workspace-types";
import { daemonRpc } from "../../lib/daemon-rpc";
import { TaskChangesView } from "../changes/TaskChangesView";

interface DiffPaneProps {
  paneId: string;
  taskId?: string;
  /** 任务摘要：用于判断 worktree / 运行状态与仓库路径 */
  task?: TaskSummary;
  visible: boolean;
}

/** 工作区分屏中的变更审阅：与 Git 页共用文件树、Monaco Diff 和行级批注。 */
export function DiffPane({ taskId, task }: DiffPaneProps) {
  if (!taskId || !task) {
    return (
      <div className="flex h-full items-center justify-center px-4 text-center text-xs text-fg-muted">
        在任务详情的「变更与审批」面板里点「在分屏中审阅」，把该任务的变更送到这里。
      </div>
    );
  }
  return (
    <TaskChangesView
      task={task}
      onFollowUp={async (id, prompt) => {
        await daemonRpc.request("task.followUp", { taskId: id, prompt, attachmentIds: [] });
      }}
    />
  );
}
