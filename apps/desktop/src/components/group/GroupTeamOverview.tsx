import { ArrowUpRight, ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import type { BotInfo } from "../../lib/workspace-types";
import { deriveTeamProgress, summarizeTeam } from "../../lib/group-team-progress";
import { BotAvatar } from "../BotAvatar";
import { botVisualStateFromRuntime } from "../../lib/bot-avatar-state";

type Rows = ReturnType<typeof deriveTeamProgress<BotInfo>>;

function statusDotClass(status: string, replying: boolean): string {
  if (status === "running" || (replying && status === "idle")) return "bg-blue";
  if (status === "queued") return "bg-fg-faint";
  if (status === "awaiting_approval" || status === "waiting_input") return "bg-amber";
  if (status === "failed") return "bg-red";
  if (status === "completed") return "bg-green";
  return "bg-fg-faint/40";
}

export function GroupTeamOverview({ rows, selectedBotId, onOpen }: {
  rows: Rows; selectedBotId?: string; onOpen: (botId: string, workerId?: string) => void;
}) {
  const [expanded, setExpanded] = useState(true);
  const totals = summarizeTeam(rows);

  return (
    <section
      aria-label="全群 Bot 进度"
      className="shrink-0 border-b border-line/60 bg-surface px-4 py-2"
    >
      <button
        type="button"
        onClick={() => setExpanded((open) => !open)}
        aria-expanded={expanded}
        className="flex w-full items-center gap-2 rounded-lg px-1 py-0.5 text-left text-[11.5px] text-fg-muted transition-colors hover:bg-hover/70"
      >
        <span className="font-medium text-fg">团队状态</span>
        <span className="text-fg-faint">{rows.length} 位成员</span>
        {totals.running > 0 && (
          <span className="inline-flex items-center gap-1 text-fg-muted">
            <span className="h-1.5 w-1.5 rounded-full bg-blue" aria-hidden />
            进行中 {totals.running}
          </span>
        )}
        {totals.attention > 0 && (
          <span className="inline-flex items-center gap-1 text-amber">
            <span className="h-1.5 w-1.5 rounded-full bg-amber" aria-hidden />
            待处理 {totals.attention}
          </span>
        )}
        {totals.done > 0 && (
          <span className="inline-flex items-center gap-1 text-fg-muted">
            <span className="h-1.5 w-1.5 rounded-full bg-green" aria-hidden />
            已完成 {totals.done}
          </span>
        )}
        {totals.failed > 0 && (
          <span className="inline-flex items-center gap-1 text-red">
            <span className="h-1.5 w-1.5 rounded-full bg-red" aria-hidden />
            异常 {totals.failed}
          </span>
        )}
        {totals.running === 0 && totals.attention === 0 && totals.done === 0 && totals.failed === 0 && (
          <span className="text-fg-faint">全部空闲</span>
        )}
        {expanded
          ? <ChevronDown size={13} aria-hidden className="ml-auto text-fg-faint" />
          : <ChevronRight size={13} aria-hidden className="ml-auto text-fg-faint" />}
      </button>

      {expanded && (
        <div className="mt-1.5 flex gap-2 overflow-x-auto pb-0.5">
          {rows.length === 0 && <span className="py-1 text-xs text-fg-faint">群内还没有 Bot。</span>}
          {rows.map(({ bot, worker, label, phase, status, replying, steps, done }) => {
            const active = selectedBotId === bot.id;
            const dot = statusDotClass(status, replying);
            const subtitleTone =
              status === "awaiting_approval" || status === "waiting_input"
                ? "text-amber"
                : status === "failed"
                  ? "text-red"
                  : "text-fg-muted";
            return (
              <button
                key={bot.id}
                type="button"
                aria-label={`打开 ${bot.name} 工作区，${label}`}
                aria-pressed={active}
                onClick={() => onOpen(bot.id, worker?.id)}
                className={`group flex w-[184px] shrink-0 flex-col gap-1 rounded-xl border px-2.5 py-2 text-left transition-colors ${
                  active
                    ? "border-line-strong bg-subtle/80"
                    : "border-line/65 bg-surface hover:border-line-strong hover:bg-subtle/40"
                }`}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <BotAvatar
                    avatar={bot.avatar}
                    size="xs"
                    state={botVisualStateFromRuntime(replying && status === "idle" ? "running" : status)}
                  />
                  <strong title={bot.name} className="min-w-0 flex-1 truncate text-[11.5px] font-medium text-fg">
                    {bot.name}
                  </strong>
                  <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${dot}`} aria-hidden />
                  <ArrowUpRight size={11} aria-hidden className="shrink-0 text-fg-faint opacity-0 transition-opacity group-hover:opacity-100" />
                </span>
                <span
                  className={`truncate text-[11px] leading-[1.35] ${subtitleTone}`}
                  title={phase ? `${label} · ${phase}` : label}
                >
                  {label}{phase ? ` · ${phase}` : ""}
                </span>
                {steps > 0 && (
                  <span className="flex items-center gap-1.5 text-[10px] tabular-nums text-fg-faint">
                    <span className="h-1 min-w-0 flex-1 overflow-hidden rounded-full bg-active">
                      <span
                        className="block h-full rounded-full bg-fg/60 transition-all"
                        style={{ width: `${Math.min(100, Math.round((done / steps) * 100))}%` }}
                      />
                    </span>
                    {done}/{steps}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
