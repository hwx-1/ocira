import type { ReactNode } from "react";
import { DropdownMenu as Menu } from "radix-ui";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  Ellipsis,
  ExternalLink,
  FolderGit2,
  GitBranch,
  GitMerge,
  Trash2
} from "lucide-react";
import { ChangeCounts } from "../../lib/file-icons";
import type { GroupAggregatedFileTouch as Touch, GroupWorktreeSummary } from "../../lib/group-changes";
import type { BotInfo } from "../../lib/workspace-types";
import { BotAvatar } from "../BotAvatar";

function ReviewMenu({ title, trigger, children, disabled, className = "" }: {
  title: string; trigger: ReactNode; children: ReactNode; disabled?: boolean; className?: string;
}) {
  return <Menu.Root modal={false}>
    <Menu.Trigger className={"oc-button gc-change-trigger " + className} title={title} aria-label={title} disabled={disabled}>
      {trigger}
    </Menu.Trigger>
    <Menu.Portal>
      <Menu.Content className="oc-popover gc-change-menu" align="end" sideOffset={5} collisionPadding={10}>
        {children}
      </Menu.Content>
    </Menu.Portal>
  </Menu.Root>;
}

export const touchKey = (t: Touch) => t.taskId + ":" + t.workerId;
const versionName = (t: Touch) => [t.botName, "第 " + t.round + " 轮", t.branch || t.workerId].join(" · ");

/** 分支/工作树选择器（对标 Codex 线程/分支级审阅入口） */
export function WorktreePicker({
  worktrees,
  selectedKey,
  bots,
  onChange
}: {
  worktrees: GroupWorktreeSummary[];
  selectedKey: string | "all";
  bots: Map<string, BotInfo>;
  onChange: (key: string | "all") => void;
}) {
  const current = selectedKey === "all" ? undefined : worktrees.find(item => item.key === selectedKey);
  const activeCount = worktrees.filter(w => w.worktreeState === "active").length;
  const label = current
    ? `${current.botName} · ${current.branch || current.workerId}`
    : `全部工作树 (${worktrees.length})`;

  if (worktrees.length === 1 && current) {
    return (
      <div className="gc-worktree-single" title={label}>
        <BotAvatar avatar={current.botId ? bots.get(current.botId)?.avatar : undefined} size="xs" />
        <span className="truncate font-medium text-fg">{current.botName}</span>
        <span className="gc-branch-chip font-code">
          <GitBranch size={11} />
          <span className="truncate">{current.branch || current.workerId}</span>
        </span>
      </div>
    );
  }

  return (
    <ReviewMenu
      className="gc-worktree-picker"
      title={"切换工作树分支 · " + label}
      trigger={
        <>
          {current ? (
            <>
              <BotAvatar avatar={current.botId ? bots.get(current.botId)?.avatar : undefined} size="xs" />
              <span className="truncate font-medium">{current.botName}</span>
              <span className="gc-branch-chip font-code">
                <GitBranch size={11} />
                <span className="truncate">{current.branch || current.workerId}</span>
              </span>
            </>
          ) : (
            <>
              <GitBranch size={13} className="shrink-0 text-fg-muted" />
              <span className="truncate font-medium">全部工作树</span>
              <span className="text-fg-muted tabular-nums">({activeCount || worktrees.length})</span>
            </>
          )}
          <ChevronDown size={13} className="shrink-0" />
        </>
      }
    >
      <Menu.RadioGroup value={selectedKey} onValueChange={value => onChange(value)}>
        <Menu.RadioItem value="all">
          <GitBranch size={14} className="shrink-0 text-fg-muted" />
          <span className="min-w-0 flex-1 truncate">全部工作树（{worktrees.length} 个分支）</span>
          <Menu.ItemIndicator><Check size={14} /></Menu.ItemIndicator>
        </Menu.RadioItem>
        {worktrees.map(wt => (
          <Menu.RadioItem key={wt.key} value={wt.key} title={`${wt.botName} · 第 ${wt.round} 轮 · ${wt.branch || wt.workerId}`}>
            <BotAvatar avatar={wt.botId ? bots.get(wt.botId)?.avatar : undefined} size="xs" />
            <span className="min-w-0 flex-1">
              <span className="flex items-center gap-1.5 truncate">
                <span className="truncate font-medium">{wt.botName}</span>
                <span className="text-[11px] text-fg-faint">第 {wt.round} 轮</span>
                {wt.worktreeState === "applied" && <span className="text-[11px] text-green">已应用</span>}
                {wt.worktreeState === "discarded" && <span className="text-[11px] text-fg-faint">已丢弃</span>}
                {wt.overlapPaths.length > 0 && (
                  <span className="inline-flex items-center gap-0.5 text-[11px] text-amber" title={`与其他分支有 ${wt.overlapPaths.length} 个重叠文件`}>
                    <AlertTriangle size={11} />{wt.overlapPaths.length}
                  </span>
                )}
              </span>
              <span className="block truncate font-code text-[11px] text-fg-muted">{wt.branch || wt.workerId}</span>
            </span>
            <span className="shrink-0 text-[11px] text-fg-faint tabular-nums">{wt.changedFiles} 文件</span>
            <Menu.ItemIndicator><Check size={14} /></Menu.ItemIndicator>
          </Menu.RadioItem>
        ))}
      </Menu.RadioGroup>
    </ReviewMenu>
  );
}

/** 分支级更多操作（位于顶部工作树交付栏） */
export function WorktreeActions({
  worktree,
  disabled,
  onInspectWorktree,
  onOpenTask,
  onDiscard
}: {
  worktree: GroupWorktreeSummary;
  disabled: boolean;
  onInspectWorktree: (botId: string, workerId: string) => void;
  onOpenTask: (taskId: string) => void;
  onDiscard: () => void;
}) {
  return (
    <ReviewMenu className="oc-button--icon" title="更多工作树操作" trigger={<Ellipsis size={16} />}>
      <Menu.Label className="grid max-w-80 gap-0.5 px-2.5 py-2 text-[11px] break-all text-fg-muted">
        <span className="font-medium text-fg">{worktree.botName} · 第 {worktree.round} 轮</span>
        <span className="font-code">{worktree.branch || worktree.workerId}</span>
      </Menu.Label>
      {worktree.botId && (
        <Menu.Item onSelect={() => onInspectWorktree(worktree.botId!, worktree.workerId)}>
          <FolderGit2 size={15} />查看工作树
        </Menu.Item>
      )}
      <Menu.Item onSelect={() => onOpenTask(worktree.taskId)}>
        <ExternalLink size={15} />打开任务对话
      </Menu.Item>
      {worktree.worktreeState === "active" && (
        <Menu.Item className="text-red" disabled={disabled} onSelect={onDiscard}>
          <Trash2 size={15} />丢弃工作树
        </Menu.Item>
      )}
    </ReviewMenu>
  );
}

/** 当多个分支修改了同一个文件时，在文件 Diff 工具栏内切换查看不同分支的版本 */
export function VersionPicker({ touches, current, bots, onChange }: {
  touches: Touch[]; current: Touch; bots: Map<string, BotInfo>; onChange: (key: string) => void;
}) {
  const selected = touchKey(current);
  const index = touches.findIndex(t => touchKey(t) === selected);
  const member = <>
    <BotAvatar avatar={current.botId ? bots.get(current.botId)?.avatar : undefined} size="xs" />
    <span className="truncate">{current.botName}</span>
  </>;
  if (touches.length === 1) {
    return <span className="gc-change-owner" title={versionName(current)}>{member}</span>;
  }
  return <ReviewMenu className="gc-change-version" title={"切换分支版本 · " + versionName(current)} trigger={<>
    {member}<span className="text-fg-muted tabular-nums">{index + 1}/{touches.length}</span><ChevronDown size={13} />
  </>}>
    <Menu.RadioGroup value={selected} onValueChange={onChange}>
      {touches.map(t => <Menu.RadioItem value={touchKey(t)} key={touchKey(t)} title={versionName(t)}>
        <BotAvatar avatar={t.botId ? bots.get(t.botId)?.avatar : undefined} size="xs" />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{t.botName} · 第 {t.round} 轮{t.worktreeState === "applied" && " · 已应用"}</span>
          <span className="block truncate font-code text-[11px] text-fg-muted">{t.branch || t.workerId}</span>
        </span>
        <ChangeCounts additions={t.additions} deletions={t.deletions} />
        <Menu.ItemIndicator><Check size={14} /></Menu.ItemIndicator>
      </Menu.RadioItem>)}
    </Menu.RadioGroup>
  </ReviewMenu>;
}

/** 单文件 Diff 工具栏的只读/定位菜单（不混入整个分支的写入交付动作） */
export function ChangeActions({
  touch,
  file,
  canFocusBranch,
  onFocusBranch,
  onInspectWorktree,
  onTask
}: {
  touch: Touch;
  file: string;
  canFocusBranch?: boolean;
  onFocusBranch?: () => void;
  onInspectWorktree: (botId: string, workerId: string) => void;
  onTask: (taskId: string) => void;
}) {
  const botId = touch.botId;
  return <ReviewMenu className="oc-button--icon" title="更多文件操作" trigger={<Ellipsis size={16} />}>
    <Menu.Label className="grid max-w-80 gap-1 px-2.5 py-2 text-[11px] break-all text-fg-muted">
      <span className="font-code">{file}</span>
      <span>{versionName(touch)}</span>
    </Menu.Label>
    {canFocusBranch && onFocusBranch && (
      <Menu.Item onSelect={onFocusBranch}>
        <GitMerge size={15} />聚焦此分支以交付
      </Menu.Item>
    )}
    {botId && <Menu.Item onSelect={() => onInspectWorktree(botId, touch.workerId)}><FolderGit2 size={15} />查看工作树</Menu.Item>}
    <Menu.Item onSelect={() => onTask(touch.taskId)}><ExternalLink size={15} />打开任务对话</Menu.Item>
  </ReviewMenu>;
}
