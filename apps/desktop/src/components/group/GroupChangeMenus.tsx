import type { ReactNode } from "react";
import { DropdownMenu as Menu } from "radix-ui";
import { Check, ChevronDown, Ellipsis, ExternalLink, FolderGit2, GitBranch } from "lucide-react";
import { ChangeCounts } from "../../lib/file-icons";
import type { GroupAggregatedFileTouch as Touch } from "../../lib/group-changes";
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

type Member = { id: string; name: string; files: number };
export function MemberFilter({ members, selected, bots, onChange }: {
  members: Member[]; selected: string; bots: Map<string, BotInfo>; onChange: (id: string) => void;
}) {
  const current = members.find(item => item.id === selected);
  return <ReviewMenu title={"按成员筛选 · " + (current?.name ?? "全部成员")}
    trigger={<><span className="truncate">{current?.name ?? "全部成员"}</span><ChevronDown size={13} /></>}>
    <Menu.RadioGroup value={selected} onValueChange={onChange}>
      <Menu.RadioItem value="all">全部成员<Menu.ItemIndicator><Check size={14} /></Menu.ItemIndicator></Menu.RadioItem>
      {members.map(row => <Menu.RadioItem key={row.id} value={row.id}>
        <BotAvatar avatar={bots.get(row.id)?.avatar} size="xs" />
        <span className="min-w-0 flex-1 truncate">{row.name}</span>
        <span className="text-fg-faint tabular-nums">{row.files}</span>
        <Menu.ItemIndicator><Check size={14} /></Menu.ItemIndicator>
      </Menu.RadioItem>)}
    </Menu.RadioGroup>
  </ReviewMenu>;
}

export const touchKey = (t: Touch) => t.taskId + ":" + t.workerId;
const versionName = (t: Touch) => [t.botName, "第 " + t.round + " 轮", t.branch || t.workerId].join(" · ");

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
  return <ReviewMenu className="gc-change-version" title={"切换沙箱 · " + versionName(current)} trigger={<>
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

export function ChangeActions({ touch, file, disabled, onSandbox, onTask, onCommit }: {
  touch: Touch; file: string; disabled: boolean;
  onSandbox: (botId: string, workerId: string) => void; onTask: (taskId: string) => void; onCommit: () => void;
}) {
  const botId = touch.botId;
  return <ReviewMenu className="oc-button--icon" title="更多变更操作" trigger={<Ellipsis size={16} />}>
    <Menu.Label className="grid max-w-80 gap-1 px-2.5 py-2 text-[11px] break-all text-fg-muted">
      <span>{file}</span>
      <span>{versionName(touch)}</span>
    </Menu.Label>
    {botId && <Menu.Item onSelect={() => onSandbox(botId, touch.workerId)}><FolderGit2 size={15} />进入沙箱</Menu.Item>}
    <Menu.Item onSelect={() => onTask(touch.taskId)}><ExternalLink size={15} />任务线程</Menu.Item>
    {touch.worktreeState === "active" && <Menu.Item disabled={disabled} onSelect={onCommit}>
      <GitBranch size={15} />提交分支
    </Menu.Item>}
  </ReviewMenu>;
}
