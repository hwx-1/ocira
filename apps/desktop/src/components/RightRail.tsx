import React from "react";
import { FolderGit2, FolderOpen, GitCompareArrows, GitPullRequest, Globe, Terminal } from "lucide-react";
import { useShell, type DockTab } from "../store/shell";

interface RightRailProps {
  worktreesActive: boolean;
  gitActive: boolean;
  /** 待审阅的引擎文件改动数量（项目文件角标） */
  filesBadge?: number;
  /** 待处理的审批数量 */
  changesBadge?: number;
  onOpenWorktrees: () => void;
  onOpenGit: () => void;
  /** 旧版整页布局回调；传入时使用整页导航，否则控制 RightDock */
  filesActive?: boolean;
  workspaceActive?: boolean;
  changesActive?: boolean;
  onOpenFiles?: () => void;
  onOpenWorkspace?: () => void;
  onOpenBrowser?: () => void;
  onToggleChanges?: () => void;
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
          title={`${badge} 处待处理`}
        >
          {badge > 99 ? "99+" : badge}
        </span>
      ) : null}
    </button>
  );
}

/**
 * 最右侧窄工具栏：前四项控制同一个 RightDock，工作树 / Git 仍是独立整页。
 */
export function RightRail(props: RightRailProps) {
  const dockOpen = useShell((state) => state.dockOpen);
  const dockTab = useShell((state) => state.dockTab);
  const toggleDock = useShell((state) => state.toggleDock);
  const legacy = Boolean(props.onOpenFiles || props.onToggleChanges);
  const item = (id: DockTab) => ({
    active: dockOpen && dockTab === id,
    onClick: () => toggleDock(id)
  });

  return (
    <aside className="flex h-full w-[52px] shrink-0 flex-col items-center gap-1 border-l border-line bg-sidebar px-1.5 py-2.5">
      <RailButton
        icon={<FolderOpen size={16} />}
        label="文件"
        badge={props.filesBadge}
        active={legacy ? props.filesActive : item("files").active}
        onClick={legacy ? () => props.onOpenFiles?.() : item("files").onClick}
      />
      <RailButton
        icon={<GitCompareArrows size={16} />}
        label="变更与审批"
        badge={props.changesBadge}
        active={(legacy ? props.changesActive : item("changes").active) || props.changesActive}
        onClick={legacy ? () => props.onToggleChanges?.() : item("changes").onClick}
      />
      <RailButton
        icon={<Terminal size={16} />}
        label="终端"
        active={legacy ? props.workspaceActive : item("terminal").active}
        onClick={legacy ? () => props.onOpenWorkspace?.() : item("terminal").onClick}
      />
      <RailButton
        icon={<Globe size={16} />}
        label="内置浏览器"
        active={!legacy && item("browser").active}
        onClick={legacy ? () => props.onOpenBrowser?.() : item("browser").onClick}
      />

      <div className="my-1 h-px w-6 bg-line" />

      <RailButton
        icon={<FolderGit2 size={16} />}
        label="工作树"
        active={props.worktreesActive}
        onClick={props.onOpenWorktrees}
      />
      <RailButton icon={<GitPullRequest size={16} />} label="Git" active={props.gitActive} onClick={props.onOpenGit} />
    </aside>
  );
}
