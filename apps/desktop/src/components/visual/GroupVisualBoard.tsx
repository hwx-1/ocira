import React, { useMemo } from "react";
import { BotAvatar } from "../BotAvatar";
import { BOT_AVATAR_MOTION_BUDGET, botVisualStateFromRuntime } from "../../lib/bot-avatar-state";
import {
  CheckCircle2,
  Circle,
  CircleX,
  ExternalLink,
  GitBranch,
  Loader2,
  ShieldAlert,
  Terminal,
  Users
} from "lucide-react";
import {
  relativeTime,
  type BotInfo,
  type GroupBoardTaskView,
  type GroupInfo,
  type GroupMemberState,
  type GroupMemberStatus,
  type GroupMessageView,
  type WorkerInfo
} from "../../lib/workspace-types";
import { buildGroupVisualAgents } from "./agent-visual-model";
import { isTerminalState } from "../../lib/group-batch";

const STATE_LABEL: Record<GroupMemberState, string> = {
  idle: "待命中",
  queued: "排队中",
  running: "工作中",
  awaiting_approval: "待审批",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
  waiting_input: "等待回答",
  interrupted: "已中断"
};

const STATE_CHIP: Record<GroupMemberState, string> = {
  idle: "bg-active text-fg-muted",
  queued: "bg-active text-fg-muted",
  running: "bg-blue/10 text-blue",
  awaiting_approval: "bg-amber-bg text-amber",
  completed: "bg-green-bg text-green",
  failed: "bg-red-bg text-red",
  cancelled: "bg-active text-fg-muted",
  waiting_input: "bg-amber-bg text-amber",
  interrupted: "bg-active text-fg-muted"
};

interface GroupVisualBoardProps {
  group: GroupInfo;
  bots: BotInfo[];
  statuses: GroupMemberStatus[];
  workers: WorkerInfo[];
  messages: GroupMessageView[];
  boardTasks: GroupBoardTaskView[];
  discussions: readonly { botId: string }[];
  openWorkerId: string | null;
  onOpenWorker: (workerId: string) => void;
  onOpenTask: (taskId: string) => void;
}

/** 群聊多机器人协作视图：以卡片墙形式展示每个机器人认领的任务、实时进度与一键打开详情 */
export function GroupVisualBoard({
  group,
  bots,
  statuses,
  workers,
  messages,
  boardTasks,
  discussions,
  openWorkerId,
  onOpenWorker,
  onOpenTask
}: GroupVisualBoardProps) {
  const cards = useMemo(
    () => buildGroupVisualAgents(group, bots, statuses, workers, messages, boardTasks, discussions),
    [group, bots, statuses, workers, messages, boardTasks, discussions]
  );

  const runningCount = cards.filter((c) => c.status === "running" || c.status === "queued").length;
  const waitingCount = cards.filter((c) => c.status === "awaiting_approval").length;
  const completedCount = cards.filter((c) => c.status === "completed").length;

  if (cards.length === 0) {
    return (
      <div className="m-auto flex flex-col items-center gap-2 px-6 text-center text-fg-faint">
        <Users size={26} />
        <div className="text-[14px] font-semibold text-fg">群内还没有机器人成员</div>
        <p className="m-0 max-w-[340px] text-[12px] leading-[1.65]">
          先在右上角「拉机器人进群」添加协作机器人，派发任务后即可在此查看每个机器人的实时认领进度。
        </p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-surface">
      {/* 顶部概览条 */}
      <div className="flex flex-wrap items-center gap-2 px-4 py-2 text-[11.5px] text-fg-muted">
        <span className="font-medium text-fg">{cards.length} 个协作机器人</span>
        {runningCount > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full bg-blue/10 px-2 py-0.5 text-blue">
            <Loader2 size={10} className="animate-spin" />
            <span>{runningCount} 工作中</span>
          </span>
        )}
        {waitingCount > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full bg-amber-bg px-2 py-0.5 text-amber">
            <ShieldAlert size={10} />
            <span>{waitingCount} 待审批</span>
          </span>
        )}
        {completedCount > 0 && (
          <span className="inline-flex items-center gap-1 rounded-full bg-green-bg px-2 py-0.5 text-green">
            <CheckCircle2 size={10} />
            <span>{completedCount} 已完成</span>
          </span>
        )}
        {cards.some(card => card.taskId) && (
          <span className="ml-auto text-[11px] text-fg-faint">可在卡片中查看任务详情</span>
        )}
      </div>

      {/* 机器人认领任务卡片墙 */}
      <div className="min-h-0 flex-1 overflow-y-auto p-4">
        <div className="grid grid-cols-1 gap-3.5 md:grid-cols-2 xl:grid-cols-3">
          {cards.map((card, idx) => {
            const isSelected = Boolean(card.workerId && card.workerId === openWorkerId);
            const isRunning = card.status === "running";
            return (
              <div
                key={card.botId}
                className={`flex flex-col overflow-hidden rounded-xl transition-colors ${
                  isSelected
                    ? "bg-active"
                    : card.status === "awaiting_approval"
                      ? "bg-amber-bg/60"
                      : isRunning
                        ? "bg-blue/5"
                        : "bg-subtle/70"
                }`}
              >
                {/* 头部：机器人身份 + 实时状态 */}
                <div className="flex items-center gap-2 px-3.5 pt-3 pb-1">
                  <BotAvatar
                    avatar={card.avatar}
                    size="md"
                    state={botVisualStateFromRuntime(card.status)}
                    animated={idx < BOT_AVATAR_MOTION_BUDGET}
                  />
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[13px] font-semibold text-fg" title={card.name}>
                      {card.name}
                    </div>
                    {card.persona && (
                      <div className="truncate text-[11px] text-fg-faint" title={card.persona}>
                        {card.persona}
                      </div>
                    )}
                  </div>
                  <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${STATE_CHIP[card.replying ? "running" : card.status]}`}>
                    {(isRunning || card.replying) && <Loader2 size={10} className="animate-spin" />}
                    {card.status === "completed" && <CheckCircle2 size={10} />}
                    {card.status === "failed" && <CircleX size={10} />}
                    {card.status === "awaiting_approval" && <ShieldAlert size={10} />}
                    {card.status === "idle" && !card.replying && <Circle size={10} />}
                    <span>{card.replying ? "讨论中" : STATE_LABEL[card.status]}</span>
                  </span>
                </div>

                {/* 主体：认领的任务 + 进度条 + 实时动态 */}
                {card.taskId && <div className="flex flex-1 flex-col gap-2.5 px-3.5 py-3">
                  <div>
                    <div className="text-[10.5px] font-medium text-fg-faint">
                      {isTerminalState(card.status) ? "最近任务" : "当前任务"}
                    </div>
                    <div className="mt-1 line-clamp-2 text-[12px] leading-[1.55] text-fg">
                      {card.claimedTaskPrompt || "暂无任务说明"}
                    </div>
                  </div>

                  {/* 进度条 */}
                  <div className="flex items-center gap-2">
                    <div className="h-1.5 flex-1 overflow-hidden rounded-full bg-active">
                      <div
                        className={`h-full rounded-full transition-[width] duration-300 ${
                          card.status === "failed"
                            ? "bg-red"
                            : card.status === "completed"
                              ? "bg-green"
                              : card.status === "awaiting_approval"
                                ? "bg-amber"
                                : "bg-blue"
                        }`}
                        style={{ width: `${card.progressPct}%` }}
                      />
                    </div>
                    <span className="shrink-0 text-[10.5px] tabular-nums text-fg-faint">{card.progressPct}%</span>
                  </div>

                  {/* Worktree / Worker 元信息 */}
                  {(card.branchName || card.round > 0 || card.queuedInstructions > 0) && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[10.5px] text-fg-faint">
                      {card.branchName && (
                        <span className="inline-flex max-w-[170px] items-center gap-1 truncate rounded-full bg-active px-2 py-0.5 font-code">
                          <GitBranch size={10} className="shrink-0" />
                          <span className="truncate">{card.branchName}</span>
                        </span>
                      )}
                      {card.round > 0 && (
                        <span className="rounded-full bg-active px-2 py-0.5">第 {card.round} 轮</span>
                      )}
                      {card.queuedInstructions > 0 && (
                        <span className="rounded-full bg-amber-bg px-2 py-0.5 text-amber">
                          排队 {card.queuedInstructions}
                        </span>
                      )}
                    </div>
                  )}

                  {/* 实时进度流 */}
                  <div className="mt-auto rounded-lg bg-subtle/75 p-2">
                    {card.resultPreview && isTerminalState(card.status) ? (
                      <div className="line-clamp-2 text-[11px] leading-[1.5] text-fg-muted">
                        {card.resultPreview}
                      </div>
                    ) : card.progressFeed.length > 0 ? (
                      <div className="flex flex-col gap-1">
                        {card.progressFeed.slice(-3).map((entry) => (
                          <div key={entry.id} className="flex items-center gap-1.5 text-[11px] text-fg-muted">
                            <span className="h-1 w-1 shrink-0 rounded-full bg-fg-faint" />
                            <span className="min-w-0 flex-1 truncate" title={entry.content}>
                              {entry.content}
                            </span>
                            <span className="shrink-0 text-[10px] text-fg-faint">
                              {relativeTime(entry.createdAt)}
                            </span>
                          </div>
                        ))}
                      </div>
                    ) : (
                      <div className="text-[11px] text-fg-faint">{card.latestProgress}</div>
                    )}
                  </div>
                </div>}

                {/* 底部操作：打开 Worker 实时详情 / 打开完整任务详情 */}
                <div className={card.taskId ? "flex items-center gap-1.5 px-3 pt-1 pb-2.5" : "flex flex-1 items-center justify-center p-6"}>
                  {card.workerId ? (
                    <button
                      type="button"
                      className="oc-button oc-button--subtle inline-flex flex-1 items-center justify-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-medium"
                      onClick={() => onOpenWorker(card.workerId!)}
                    >
                      <Terminal size={11} />
                      <span>实时详情</span>
                    </button>
                  ) : null}
                  {card.taskId ? (
                    <button
                      type="button"
                      className="oc-button oc-button--subtle inline-flex flex-1 items-center justify-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-medium"
                      onClick={() => onOpenTask(card.taskId!)}
                    >
                      <span>任务详情</span>
                      <ExternalLink size={11} />
                    </button>
                  ) : (
                    <span className="text-[12px] text-fg-muted">{card.replying ? "正在回复群消息" : "等待任务派发"}</span>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
