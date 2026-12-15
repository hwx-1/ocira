import { Activity, ArrowUpRight, ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import type { BotInfo } from "../../lib/workspace-types";
import { deriveTeamProgress, summarizeTeam } from "../../lib/group-team-progress";
import { BotAvatar } from "../BotAvatar";
import { botVisualStateFromRuntime } from "../../lib/bot-avatar-state";

type Rows = ReturnType<typeof deriveTeamProgress<BotInfo>>;

export function GroupTeamOverview({ rows, selectedBotId, onOpen }: {
  rows: Rows; selectedBotId?: string; onOpen: (botId: string, workerId?: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const totals = summarizeTeam(rows);
  return (
    <section aria-label="全群 Bot 进度" className="shrink-0 border-y border-line bg-subtle/50 px-3 py-2">
      <button type="button" onClick={() => setExpanded((open) => !open)} aria-expanded={expanded}
        className="flex w-full flex-wrap items-center gap-x-2 gap-y-0.5 rounded-md px-1 py-1 text-left text-[11px] text-fg-muted hover:bg-hover">
        <Activity size={14} aria-hidden className={totals.running ? "text-blue" : "text-fg-muted"} />
        <span className="font-semibold text-fg">全群进度</span>
        <span>{rows.length} 位 Bot</span>
        <span className="text-blue">进行中 {totals.running}</span>
        <span className={totals.attention > 0 ? "text-amber" : ""}>待处理 {totals.attention}</span>
        <span>已完成 {totals.done}</span>
        {totals.failed > 0 && <span className="text-red">失败/中断 {totals.failed}</span>}
        {expanded ? <ChevronDown size={13} aria-hidden className="ml-auto" /> : <ChevronRight size={13} aria-hidden className="ml-auto" />}
      </button>
      {expanded && (
        <div className="flex gap-2 overflow-x-auto px-1 pt-1 pb-0.5">
          {rows.length === 0 && <span className="py-1 text-xs text-fg-muted">群内还没有 Bot。</span>}
          {rows.map(({ bot, worker, label, phase, status, replying, steps, done }) => (
            <button key={bot.id} type="button" aria-label={`打开 ${bot.name} 工作区，${label}`}
              aria-pressed={selectedBotId === bot.id} onClick={() => onOpen(bot.id, worker?.id)}
              className={`group flex w-[156px] shrink-0 flex-col gap-1 rounded-lg border px-2 py-1.5 text-left hover:bg-hover focus-visible:outline-2 focus-visible:outline-blue ${selectedBotId === bot.id ? "border-blue bg-blue/8" : "border-line bg-surface"}`}>
              <span className="flex min-w-0 items-center gap-1.5">
                <BotAvatar avatar={bot.avatar} size="xs" state={botVisualStateFromRuntime(replying && status === "idle" ? "running" : status)} />
                <strong title={bot.name} className="min-w-0 flex-1 truncate text-[11px] font-medium text-fg">{bot.name}</strong>
                <ArrowUpRight size={11} aria-hidden className="shrink-0 text-fg-faint" />
              </span>
              <span className={`truncate text-[11px] ${status === "awaiting_approval" || status === "waiting_input" ? "text-amber" : status === "failed" ? "text-red" : "text-fg-muted"}`} title={phase ? `${label} · ${phase}` : label}>
                {label}{phase ? ` · ${phase}` : ""}
              </span>
              {steps > 0 && <span className="flex items-center gap-1.5 text-[10px] tabular-nums text-fg-faint">
                <progress aria-label={`${bot.name} 已完成步骤`} className="h-1 min-w-0 flex-1 accent-accent" value={done} max={steps} />{done}/{steps}
              </span>}
            </button>
          ))}
        </div>
      )}
    </section>
  );
}
