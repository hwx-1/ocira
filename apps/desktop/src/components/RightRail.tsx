import React from "react";
import { FolderGit2, FolderOpen, GitCompareArrows, GitPullRequest, Globe, Terminal } from "lucide-react";

interface RightRailProps {
  filesActive: boolean;
  workspaceActive: boolean;
  worktreesActive: boolean;
  gitActive: boolean;
  changesActive: boolean;
  /** 待审阅的引擎文件改动数量（项目文件角标） */
  filesBadge?: number;
  onOpenFiles: () => void;
  onOpenWorkspace: () => void;
  onOpenBrowser: () => void;
  onOpenWorktrees: () => void;
  onOpenGit: () => void;
  onToggleChanges: () => void;
}

function RailButton({
  icon,
  label,
  active,
  badge,
  onClick
}: {
  icon: React.ReactNode;
  label: string;
  active?: boolean;
  badge?: number;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      className={`relative flex h-9 w-9 items-center justify-center rounded-lg ${
        active ? "bg-active text-fg" : "text-fg-muted hover:bg-hover hover:text-fg"
      }`}
    >
      {icon}
      {badge ? (
        <span
          className="absolute top-0.5 right-0.5 flex h-4 min-w-4 items-center justify-center rounded-full bg-amber-bg px-1 text-[10px] font-medium text-amber"
          title={`${badge} 处 Agent 改动待审阅`}
        >
          {badge}
        </span>
      ) : null}
    </button>
  );
}

/**
 * 右侧工具栏（对齐 Trae / Codex 的布局）：项目相关的工具入口放右侧，
 * 左侧栏只保留通用功能（新建任务 / 对话 / 群聊 / 库 / 项目列表）。
 */
export function RightRail(props: RightRailProps) {
  return (
    <aside className="flex h-full w-[52px] shrink-0 flex-col items-center gap-1 border-l border-line bg-sidebar px-1.5 py-2.5">
      <RailButton
        icon={<FolderOpen size={16} />}
        label="项目文件"
        active={props.filesActive}
        badge={props.filesBadge}
        onClick={props.onOpenFiles}
      />
      <RailButton icon={<Terminal size={16} />} label="终端" active={props.workspaceActive} onClick={props.onOpenWorkspace} />
      <RailButton icon={<Globe size={16} />} label="内置浏览器" onClick={props.onOpenBrowser} />
      <RailButton icon={<FolderGit2 size={16} />} label="工作树" active={props.worktreesActive} onClick={props.onOpenWorktrees} />
      <RailButton icon={<GitPullRequest size={16} />} label="Git" active={props.gitActive} onClick={props.onOpenGit} />
      <RailButton icon={<GitCompareArrows size={16} />} label="代码更改" active={props.changesActive} onClick={props.onToggleChanges} />
    </aside>
  );
}
