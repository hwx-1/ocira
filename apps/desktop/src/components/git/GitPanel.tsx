import React from "react";
import type { ProjectInfo, TaskSummary } from "../../lib/workspace-types";
import { useShell } from "../../store/shell";
import { GitCollabWorkspace } from "./GitCollabWorkspace";

interface GitPanelProps {
  connected: boolean;
  projects: ProjectInfo[];
  tasks: TaskSummary[];
  selectedTaskId: string | null;
  /** 把 PR 的失败检查与评审意见，或行级批注回灌给某个任务（同任务续跑） */
  onFollowUp: (taskId: string, prompt: string) => Promise<void>;
  onOpenFile?: (absolutePath: string) => void;
  onSelectTask?: (taskId: string) => void;
  compact?: boolean;
  active?: boolean;
  reviewOnly?: boolean;
  defaultPath?: string;
  onExpand?: () => void;
  expanded?: boolean;
}

/** Git 协同管理中心宿主（保留 GitPanel 导出以兼容 Workspace.tsx 与 DockToolPanes.tsx）。 */
export function GitPanel({
  connected,
  projects,
  tasks,
  selectedTaskId,
  onFollowUp,
  onOpenFile,
  onSelectTask,
  compact,
  active = true,
  reviewOnly = false,
  defaultPath,
  onExpand,
  expanded
}: GitPanelProps) {
  const destination = useShell(state => state.gitDestination);
  return (
    <GitCollabWorkspace
      destination={destination ?? undefined}
      connected={connected}
      projects={projects}
      tasks={tasks}
      selectedTaskId={selectedTaskId}
      onFollowUp={onFollowUp}
      onOpenFile={onOpenFile}
      onSelectTask={onSelectTask}
      compact={compact}
      active={active}
      reviewOnly={reviewOnly}
      defaultPath={destination?.cwd ?? defaultPath}
      onExpand={onExpand}
      expanded={expanded}
    />
  );
}
