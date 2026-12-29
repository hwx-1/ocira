import { ChevronDown, ChevronRight } from "lucide-react";
import { useState } from "react";
import type { BotInfo } from "../../lib/workspace-types";
import { deriveTeamProgress, summarizeTeam } from "../../lib/group-team-progress";
import { BotAvatar } from "../BotAvatar";
import { BOT_AVATAR_MOTION_BUDGET, botVisualStateFromRuntime } from "../../lib/bot-avatar-state";

type Rows = ReturnType<typeof deriveTeamProgress<BotInfo>>;

function statusDotClass(status: string, replying: boolean): string {
  if (status === "running" || (replying && status === "idle")) return "bg-blue";
  if (status === "queued") return "bg-fg-faint";
  if (status === "awaiting_approval" || status === "waiting_input") return "bg-amber";
  if (status === "failed") return "bg-red";
  if (status === "completed") return "bg-green";
  return "bg-fg-faint/45";
}

function avatarRingClass(status: string, replying: boolean, active: boolean): string {
  if (active) return "ring-2 ring-accent ring-offset-1 ring-offset-surface";
  if (status === "awaiting_approval" || status === "waiting_input") return "ring-2 ring-amber/80";
  if (status === "failed") return "ring-2 ring-red/75";
  if (status === "running" || (replying && status === "idle")) return "ring-2 ring-blue/70";
  if (status === "completed") return "ring-1 ring-green/55";
  return "ring-1 ring-line/70 hover:ring-line-strong";
}

export function GroupTeamOverview({ rows, selectedBotId, onOpen }: {
  rows: Rows; selectedBotId?: string; onOpen: (botId: string, workerId?: string) => void;
}) {
  const [expanded, setExpanded] = useState<boolean>();
  const [hoveredBotId, setHoveredBotId] = useState<string | null>(null);
  const totals = summarizeTeam(rows);
  const showMembers = expanded ?? Boolean(selectedBotId || totals.running || totals.attention || totals.failed);
  const hovered = hoveredBotId ? rows.find((r) => r.bot.id === hoveredBotId) : undefined;

  return (
    <section
      aria-label="全群 Bot 进度"
      className="shrink-0 border-b border-line/60 bg-surface px-4 py-2"
    >
      <button
        type="button"
        onClick={() => setExpanded(!showMembers)}
        aria-expanded={showMembers}
        className="flex w-full flex-wrap items-center gap-x-2 gap-y-1 rounded-lg px-1 py-0.5 text-left text-[11.5px] text-fg-muted transition-colors hover:bg-hover/70"
      >
        <span className="shrink-0 font-medium text-fg">团队状态</span>
        <span className="shrink-0 text-fg-faint">{rows.length} 位成员</span>
        {totals.running > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 text-fg-muted">
            <span className="h-1.5 w-1.5 rounded-full bg-blue" aria-hidden />
            进行中 {totals.running}
          </span>
        )}
        {totals.attention > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 text-amber">
            <span className="h-1.5 w-1.5 rounded-full bg-amber" aria-hidden />
            待处理 {totals.attention}
          </span>
        )}
        {totals.done > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 text-fg-muted">
            <span className="h-1.5 w-1.5 rounded-full bg-green" aria-hidden />
            已完成 {totals.done}
          </span>
        )}
        {totals.failed > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 text-red">
            <span className="h-1.5 w-1.5 rounded-full bg-red" aria-hidden />
            异常 {totals.failed}
          </span>
        )}
        {totals.running === 0 && totals.attention === 0 && totals.done === 0 && totals.failed === 0 && (
          <span className="shrink-0 text-fg-faint">全部空闲</span>
        )}
        {hovered && (
          <span className="min-w-0 truncate text-[11px] text-fg-muted">
            · <strong className="font-medium text-fg">{hovered.bot.name}</strong> {hovered.label}
            {hovered.phase ? ` · ${hovered.phase}` : ""}
            {hovered.steps > 0 ? ` (${hovered.done}/${hovered.steps})` : ""}
          </span>
        )}
        {showMembers
          ? <ChevronDown size={13} aria-hidden className="ml-auto shrink-0 text-fg-faint" />
          : <ChevronRight size={13} aria-hidden className="ml-auto shrink-0 text-fg-faint" />}
      </button>

      {showMembers && (
        <div
          data-team-avatar-grid
          className="mt-2 flex flex-wrap items-center gap-2 px-1 pb-0.5"
        >
          {rows.length === 0 && <span className="py-1 text-xs text-fg-faint">群内还没有 Bot。</span>}
          {rows.map(({ bot, worker, label, phase, status, replying, steps, done }, idx) => {
            const active = selectedBotId === bot.id;
            const dot = statusDotClass(status, replying);
            const ring = avatarRingClass(status, replying, active);
            const isWorking = status === "running" || (replying && status === "idle");
            const tooltip = [
              bot.name,
              label,
              phase || undefined,
              steps > 0 ? `${done}/${steps}` : undefined
            ]
              .filter(Boolean)
              .join(" · ");

            return (
              <button
                key={bot.id}
                type="button"
                data-team-member={bot.id}
                title={tooltip}
                aria-label={`打开 ${bot.name} 工作区，${label}`}
                aria-pressed={active}
                onClick={() => onOpen(bot.id, worker?.id)}
                onMouseEnter={() => setHoveredBotId(bot.id)}
                onMouseLeave={() => setHoveredBotId((cur) => (cur === bot.id ? null : cur))}
                onFocus={() => setHoveredBotId(bot.id)}
                onBlur={() => setHoveredBotId((cur) => (cur === bot.id ? null : cur))}
                className={`relative inline-flex shrink-0 items-center justify-center rounded-full p-0.5 transition-transform hover:scale-105 ${ring}`}
              >
                <BotAvatar
                  avatar={bot.avatar}
                  size="sm"
                  state={botVisualStateFromRuntime(isWorking ? "running" : status)}
                  animated={idx < BOT_AVATAR_MOTION_BUDGET}
                />
                <span
                  aria-hidden
                  className={`absolute -right-0.5 -bottom-0.5 h-2.5 w-2.5 rounded-full ring-2 ring-surface ${dot} ${
                    isWorking ? "motion-safe:animate-pulse" : ""
                  }`}
                />
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
