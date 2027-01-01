import { useGroupModelName } from "./GroupModelNames";
import { useMemo, useState } from "react";
import { ChevronRight, CircleDashed, FileDiff, FolderOpen, UserPlus } from "lucide-react";
import type { BotInfo, GroupBoardTaskView, GroupMessageView } from "../../lib/workspace-types";
import { type deriveTeamProgress, summarizeTeam } from "../../lib/group-team-progress";
import { botVisualStateFromRuntime } from "../../lib/bot-avatar-state";
import { recentGroupAssets } from "../../lib/group-presentation";
import type { useGroupChanges } from "../../hooks/useGroupChanges";
import { BotAvatar } from "../BotAvatar";
import { GeneratedAssetCards } from "../thread/GeneratedAssetCards";

export function GroupActivityRail({ rows, coordinatorId, projectPath, tasks, plan, reviewBlocked, decisionNeeded, messages, changes,
  onBoard, onMembers, onInspect, onChanges, onDecision, decisionLabel }: {
  rows: ReturnType<typeof deriveTeamProgress<BotInfo>>;
  coordinatorId?: string | null;
  projectPath: string;
  tasks: GroupBoardTaskView[];
  plan: GroupBoardTaskView[];
  reviewBlocked?: boolean;
  decisionNeeded?: boolean;
  messages: GroupMessageView[];
  changes: ReturnType<typeof useGroupChanges>["activeSummary"];
  onBoard: () => void;
  onMembers: () => void;
  onInspect: (botId: string, workerId?: string) => void;
  onChanges: () => void;
  onDecision?: () => void;
  decisionLabel?: string;
}) {
  const [showAll, setShowAll] = useState(false);
  const assets = useMemo(() => recentGroupAssets(messages, tasks), [messages, tasks]);
  const current = plan.length ? plan : tasks;
  const done = current.filter(task => task.status === "completed").length;
  const modelName = useGroupModelName();
  const counts = summarizeTeam(rows);
  const attention = rows.find(row => row.status === "awaiting_approval" || row.status === "waiting_input");
  return <aside aria-label="团队动态" className="gc-rail">
    <section>
      <button type="button" className="gc-section-heading" onClick={onBoard}>
        <span>团队进度</span>
        <span className="inline-flex items-center gap-0.5 text-[11px] font-normal text-fg-faint">任务板<ChevronRight size={13} /></span>
      </button>
      {reviewBlocked ? <button type="button" className="text-xs text-fg-muted hover:text-fg" onClick={onBoard}>
        {decisionNeeded ? "待决定" : "验收未通过"}
      </button> : current.length > 0 ? <>
        <div className="flex items-center justify-between gap-1 text-xs">
          <span>{plan.length ? "当前计划" : "全部任务"}</span>
          <span className="text-accent tabular-nums">{done} / {current.length} 已完成</span>
        </div>
        <div className="gc-meter" role="progressbar" aria-label="任务完成进度" aria-valuemin={0}
          aria-valuemax={current.length} aria-valuenow={done}>
          <span style={{ width: done * 100 / current.length + "%" }} />
        </div>
      </> : <div className="text-xs text-fg-muted">
        {counts.running ? counts.running + " 位成员工作中" : "暂无任务"}
        {counts.attention > 0 && " · " + counts.attention + " 位等待处理"}
      </div>}
      {onDecision ? <button className="gc-attention" type="button" onClick={onDecision}>
        <CircleDashed size={16} /><span className="line-clamp-2">{decisionLabel ?? "查看待选方案"}</span><ChevronRight size={14} />
      </button> : attention && <button type="button" className="gc-attention"
        onClick={() => onInspect(attention.bot.id, attention.worker?.id)}>
        <CircleDashed size={16} /><span className="truncate">{attention.bot.name} · {attention.label}</span><ChevronRight size={14} />
      </button>}
    </section>
    <section>
      <button type="button" className="gc-section-heading" onClick={onMembers}>
        <span>群成员 <small>{rows.length}</small></span>
        <span className="inline-flex items-center gap-1 text-[11px] font-normal text-fg-faint"><UserPlus size={13} />管理</span>
      </button>
      {rows.map(({bot, worker, active, status, replying, label, phase, steps, done}) => {
        const task = current.find(t => (t.claimedByBotId ?? t.assigneeBotId) === bot.id && t.taskId && t.taskId === worker?.taskId);
        const detail = phase || task?.title || bot.persona || (bot.preferredModelId && modelName(bot.preferredModelId)) || "查看工作区";
        return <button key={bot.id} className="gc-member" type="button" title={bot.name + " · " + detail}
          onClick={() => onInspect(bot.id, worker?.id)}>
          <BotAvatar avatar={bot.avatar} size="sm" state={botVisualStateFromRuntime(replying && !active ? "running" : status)} />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium">{bot.name}{bot.id === coordinatorId && bot.name.trim() !== "总控" && <small>总控</small>}</span>
            <span className="mt-0.5 block truncate text-[11.5px] text-fg-faint">{active && steps > 0 && done + "/" + steps + " · "}{detail}</span>
          </span>
          <small data-status={replying && !active ? "running" : status}>{label}</small>
        </button>;
      })}
    </section>
    <section>
      <div className="gc-section-heading"><span>产物与变更 <small>{assets.length}</small></span><FolderOpen size={14} /></div>
      {assets.length ? <>
        <GeneratedAssetCards assets={showAll ? assets : assets.slice(0, 3)} projectPath={projectPath} variant="compact" />
        {assets.length > 3 && <button type="button" className="mt-2 text-xs text-accent" onClick={() => setShowAll(!showAll)}>
          {showAll ? "收起" : "查看全部文件"}
        </button>}
      </> : <span className="text-xs text-fg-muted">群内生成的素材会显示在这里</span>}
      <button type="button" className="gc-changes" onClick={onChanges}>
        <FileDiff size={15} />{changes.totalFiles ? changes.totalFiles + " 个文件" : "查看代码变更"}
        {changes.totalFiles > 0 && <><span className="text-green">+{changes.totalAdditions}</span>
          <span className="text-red">−{changes.totalDeletions}</span></>}
        <ChevronRight size={14} />
      </button>
      {changes.conflictFileCount > 0 && <div className="mt-1 text-xs text-amber">{changes.conflictFileCount} 处同文件冲突</div>}
    </section>
  </aside>;
}
