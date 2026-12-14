import React, { useEffect, useMemo, useState } from "react";
import type { TaskSummary, ProjectInfo } from "../../lib/workspace-types";
import { useRepoChanges, type ChangesSource } from "../../lib/useRepoChanges";
import { ChangesWorkspace } from "../changes/ChangesWorkspace";

interface GitPanelProps {
  connected: boolean;
  projects: ProjectInfo[];
  tasks: TaskSummary[];
  selectedTaskId: string | null;
  /** 把 PR 的失败检查与评审意见，或行级批注回灌给某个任务（同任务续跑） */
  onFollowUp: (taskId: string, prompt: string) => Promise<void>;
  onOpenFile?: (absolutePath: string) => void;
  compact?: boolean;
}

/** Git 集成：仓库选择 + IDE 式变更审阅 + 提交 / 推送 / AI 草稿 / PR。 */
export function GitPanel({ connected, projects, tasks, selectedTaskId, onFollowUp, onOpenFile, compact }: GitPanelProps) {
  const options = useMemo(() => {
    const list: Array<{ path: string; label: string; worktreeTaskId?: string; branch?: string; baseRef?: string }> = projects.map((project) => ({
      path: project.path,
      label: project.name
    }));
    for (const task of tasks) {
      if (task.isolation === "worktree" && task.worktreePath) {
        list.push({
          path: task.worktreePath,
          label: `工作树 · ${task.branchName ?? task.id}`,
          worktreeTaskId: task.id,
          branch: task.branchName ?? undefined,
          baseRef: task.baseRef ?? undefined
        });
      }
    }
    const seen = new Set<string>();
    return list.filter((option) => {
      if (seen.has(option.path)) return false;
      seen.add(option.path);
      return true;
    });
  }, [projects, tasks]);

  const [path, setPath] = useState("");

  // 默认仓库：当前任务的工作树 / 工作区，否则第一个项目。
  useEffect(() => {
    if (path || options.length === 0) return;
    const selected = tasks.find((task) => task.id === selectedTaskId);
    const preferred = selected?.worktreePath ?? selected?.workspacePath;
    setPath(preferred && options.some((option) => option.path === preferred) ? preferred : options[0].path);
  }, [options, tasks, selectedTaskId, path]);

  const option = options.find((item) => item.path === path) ?? null;
  const source = useMemo<ChangesSource | null>(() => {
    if (!path) return null;
    return option?.worktreeTaskId
      ? { kind: "worktree", cwd: path, taskId: option.worktreeTaskId, baseRef: option.baseRef }
      : { kind: "local", cwd: path };
  }, [path, option?.worktreeTaskId, option?.baseRef]);

  const controller = useRepoChanges(source, true);

  return (
    <ChangesWorkspace
      controller={controller}
      source={source}
      connected={connected}
      tasks={tasks}
      selectedTaskId={selectedTaskId}
      reviewTaskId={option?.worktreeTaskId ?? selectedTaskId}
      onFollowUp={onFollowUp}
      onOpenFile={onOpenFile}
      compact={compact}
      defaultShowWorkflow
      worktree={option?.worktreeTaskId ? {
        branch: option.branch,
        baseRef: option.baseRef,
        state: tasks.find((task) => task.id === option.worktreeTaskId)?.worktreeState,
        running: (() => {
          const task = tasks.find((item) => item.id === option.worktreeTaskId);
          return task?.status === "running" || task?.status === "queued";
        })()
      } : undefined}
      repositoryPicker={
        <select
          className="h-7 w-[190px] min-w-0 max-w-[190px] rounded-md border border-line bg-surface px-1.5 text-[11.5px] text-fg outline-none focus:border-amber-border"
          value={path}
          onChange={(event) => setPath(event.target.value)}
          title="选择仓库或任务工作树"
        >
          {options.length === 0 && <option value="">未注册项目</option>}
          {options.map((item) => (
            <option key={item.path} value={item.path}>{item.label}</option>
          ))}
        </select>
      }
    />
  );
}
