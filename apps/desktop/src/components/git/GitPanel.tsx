import React, { useMemo, useState } from "react";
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
  active?: boolean;
  reviewOnly?: boolean;
  defaultPath?: string;
  onExpand?: () => void;
}

/** Git 集成：仓库选择 + IDE 式变更审阅 + 提交 / 推送 / AI 草稿 / PR。 */
export function GitPanel({ connected, projects, tasks, selectedTaskId, onFollowUp, onOpenFile, compact, active = true, reviewOnly = false, defaultPath, onExpand }: GitPanelProps) {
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
    if (defaultPath && !list.some((item) => item.path === defaultPath)) {
      list.push({ path: defaultPath, label: defaultPath.split(/[\\/]/).filter(Boolean).at(-1) ?? defaultPath });
    }
    const seen = new Set<string>();
    return list.filter((option) => {
      if (seen.has(option.path)) return false;
      seen.add(option.path);
      return true;
    });
  }, [projects, tasks, defaultPath]);

  const [selection, setSelection] = useState("");
  const selected = tasks.find((task) => task.id === selectedTaskId);
  const preferred = defaultPath || selected?.worktreePath || selected?.workspacePath;
  const path = (options.some((item) => item.path === selection) && selection)
    || options.find((item) => item.path === preferred)?.path || options[0]?.path || "";

  const option = options.find((item) => item.path === path) ?? null;
  const source = useMemo<ChangesSource | null>(() => {
    if (!path) return null;
    return option?.worktreeTaskId
      ? { kind: "worktree", cwd: path, taskId: option.worktreeTaskId, baseRef: option.baseRef }
      : { kind: "local", cwd: path };
  }, [path, option?.worktreeTaskId, option?.baseRef]);

  const controller = useRepoChanges(source, active && connected);

  return (
    <ChangesWorkspace
      controller={controller}
      source={source}
      connected={connected}
      tasks={tasks}
      selectedTaskId={selectedTaskId}
      reviewTaskId={option?.worktreeTaskId ?? (selected?.workspacePath === path ? selected.id : null)}
      reviewOnly={reviewOnly}
      onExpand={onExpand}
      onFollowUp={onFollowUp}
      onOpenFile={onOpenFile}
      compact={compact}
      defaultShowWorkflow={!reviewOnly}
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
          className="oc-field h-7 w-[190px] min-w-0 max-w-[190px] px-1.5 text-[11.5px]"
          value={path}
          onChange={(event) => setSelection(event.target.value)}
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
