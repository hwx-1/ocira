import React, { useEffect, useMemo, useRef } from "react";
import { ArrowUpRight, ChevronDown, GitBranch, Terminal, Users } from "lucide-react";
import { BotAvatar } from "../BotAvatar";
import { BOT_AVATAR_MOTION_BUDGET, botVisualStateFromRuntime } from "../../lib/bot-avatar-state";
import type {
  BotInfo, GroupBoardTaskView, GroupInfo, GroupMemberStatus, GroupMessageView, WorkerInfo
} from "../../lib/workspace-types";
import { buildGroupVisualAgents } from "./agent-visual-model";
import { isTerminalState } from "../../lib/group-batch";
import {
  boardClosed, currentStep, scopeGroupVisualWork, shortUpdate, taskStepCount, workIndex, workPriority, workTone, type WorkSignals
} from "../../lib/group-work";
import { GroupWorkStatus } from "../group/GroupWorkStatus";

interface GroupVisualBoardProps extends WorkSignals {
  group: GroupInfo;
  threadId?: string | null;
  currentPlanId?: number;
  bots: BotInfo[];
  statuses: GroupMemberStatus[];
  workers: WorkerInfo[];
  messages: GroupMessageView[];
  boardTasks: GroupBoardTaskView[];
  discussions: readonly { botId: string }[];
  openWorkerId: string | null;
  onOpenWorker: (workerId: string) => void;
  onOpenTask: (taskId: string) => void;
  onOpenAssignment?: (boardId: string) => void;
  focusBotId?: string;
}

export function GroupVisualBoard({
  group, threadId, currentPlanId, bots, statuses, workers, messages, boardTasks, discussions, streams, approvalTaskIds,
  openWorkerId, onOpenWorker, onOpenTask, onOpenAssignment, focusBotId
}: GroupVisualBoardProps) {
  const focusRef = useRef<HTMLElement>(null);
  const scoped = useMemo(
    () => scopeGroupVisualWork({
      groupId: group.id, threadId, boardTasks, statuses, workers, messages, currentPlanId, approvalTaskIds
    }),
    [group.id, threadId, boardTasks, statuses, workers, messages, currentPlanId, approvalTaskIds]
  );
  const cards = useMemo(
    () => buildGroupVisualAgents(group, bots, scoped.statuses, scoped.workers, scoped.messages, scoped.boardTasks, discussions),
    [group, bots, scoped.statuses, scoped.workers, scoped.messages, scoped.boardTasks, discussions]
  );
  const work = useMemo(() => workIndex(scoped.boardTasks,
    { statuses: scoped.statuses, streams, approvalTaskIds }), [scoped.boardTasks, scoped.statuses, streams, approvalTaskIds]);

  const rows = cards.map(card => {
    const assigned = work.owned.get(card.botId) ?? [];
    const linked = card.taskId ? assigned.find(task => task.taskId === card.taskId) : undefined;
    const hasDirect = Boolean(card.taskId && !linked);
    const directState = card.taskId && approvalTaskIds?.has(card.taskId) && !isTerminalState(card.status)
      ? "awaiting_approval" as const : card.status;
    const primary = assigned[0];
    const preferDirect = hasDirect && (!primary ||
      workPriority(directState) < workPriority(work.get(primary).state) ||
      (directState === "running" && work.get(primary).state === "running"));
    const task = preferDirect ? undefined : primary;
    const activity = task && work.get(task);
    const taskId = task ? task.taskId : card.taskId;
    const stream = taskId ? streams?.[taskId] : undefined;
    const state = activity?.state ?? directState;
    const latest = task ? boardClosed(task) : isTerminalState(card.status);
    const matching = taskId && card.taskId === taskId;
    const detail = activity?.detail || (matching ? latest
      ? shortUpdate(card.resultPreview || stream?.error)
      : currentStep(stream) || shortUpdate(card.latestProgress) : "");
    const extra = assigned.filter(item => item !== task);
    return {
      card, state, task, taskId, activity, latest, extra, detail, stream,
      extraDirect: Boolean(hasDirect && task), matching,
      title: task?.title || card.claimedTaskPrompt || stream?.goalSummary || stream?.nodeTitle || "群内任务",
      priority: !task && !taskId && card.replying ? 1 : workPriority(state)
    };
  });
  const people = rows.filter(row => row.task || row.taskId || row.card.replying).sort((a, b) => a.priority - b.priority);
  const idle = rows.filter(row => !row.task && !row.taskId && !row.card.replying);
  const underway = people.filter(row => row.priority === 1).length;
  const waiting = people.filter(row => row.priority === 0).length;
  const failed = people.filter(row => workTone(row.state) === "danger").length;
  useEffect(() => {
    if (focusBotId && focusRef.current) {
      focusRef.current.focus({ preventScroll: true });
      focusRef.current.scrollIntoView({ block: "center" });
    }
  }, [focusBotId]);

  if (!cards.length) return <div className="m-auto flex flex-col items-center gap-3 text-sm text-fg-muted">
    <Users size={24} aria-hidden="true" />从右上角添加群成员
  </div>;

  return <section className="gw-scroll" aria-label="成员协作">
    <div className="gw-content">
      <header className="gw-top">
        <h2>成员分工</h2>
        <div className="gw-counters" role="status">
          <span>{cards.length} 位成员</span>
          {underway > 0 && <span data-tone="live">{underway} 进行中</span>}
          {waiting > 0 && <span data-tone="attention">{waiting} 待处理</span>}
          {failed > 0 && <span data-tone="danger">{failed} 失败</span>}
        </div>
      </header>
      {!!people.length && <div className="gw-person-grid gw-columns" aria-hidden="true">
        <span>成员</span><span>分配的任务</span><span>当前步骤 / 结果</span><span>状态</span>
      </div>}
      {people.map(({ card, task, activity, taskId, state, matching, latest, extra, extraDirect, title, detail, stream }, idx) => {
        const replyingOnly = !task && !taskId && card.replying;
        const worker = taskId && scoped.workers.find(item => item.groupId === group.id && item.taskId === taskId &&
          item.botId === card.botId && item.state !== "released" && !item.releasedAt);
        const workerId = worker ? worker.id : matching ? card.workerId : null;
        const hasInfo = !!(extra.length || extraDirect || (matching &&
          (card.progressFeed.length || card.branchName || card.round || card.queuedInstructions)));
        const focused = focusBotId === card.botId;
        return <article key={card.botId} className="gw-person" aria-label={card.name}
          ref={focused ? focusRef : undefined} tabIndex={-1}
          data-selected={focused || (!!workerId && openWorkerId === workerId) || undefined}>
          <div className="gw-person-grid">
            <div className="gw-identity" title={card.persona || card.name}>
              <BotAvatar avatar={card.avatar} size="md" state={botVisualStateFromRuntime(replyingOnly ? "running" : state)}
                animated={idx < BOT_AVATAR_MOTION_BUDGET} />
              <div>
                <strong>{card.name}</strong>
                {card.persona && card.persona.length <= 16 && card.persona !== card.name && <small>{card.persona}</small>}
              </div>
            </div>
            {replyingOnly ? <>
              <span className="gw-title">群内讨论</span>
              <span className="gw-update">正在回复群消息</span>
              <GroupWorkStatus state="running" label="讨论中" />
            </> : <>
              <div className="gw-title">
                <span className="sr-only">{latest ? "最近任务" : "当前任务"}</span>
                {task && onOpenAssignment
                  ? <button type="button" onClick={() => onOpenAssignment(task.id)} title={`在任务板定位 · ${task.title}`}><span>{title}</span><ArrowUpRight size={13} /></button>
                  : <span>{title}</span>}
              </div>
              <span className="gw-update" data-tone={workTone(state)} title={detail || undefined}>
                {detail || (state === "running" ? "等待步骤更新" : "—")}
              </span>
              <GroupWorkStatus state={state} label={activity?.label} percent={activity?.percent}
                steps={activity?.steps ?? (state === "running" ? taskStepCount(stream) : "")} />
            </>}
          </div>
          {!replyingOnly && <div className="gw-person-links">
            {card.replying && <span>正在回复群消息</span>}
            {workerId && <button type="button" aria-pressed={openWorkerId === workerId} onClick={() => onOpenWorker(workerId)}>
              <Terminal size={13} />实时执行
            </button>}
            {taskId && <button type="button" onClick={() => onOpenTask(taskId)}>
              {state === "awaiting_approval" ? "查看申请" : workTone(state) === "danger" ? "查看原因" :
                state === "completed" ? "查看交付" : "任务详情"}<ArrowUpRight size={13} /></button>}
            {hasInfo && <details className="gw-more">
              <summary>{extra.length || extraDirect ? "另有 " + (extra.length + Number(extraDirect)) + " 项任务" : "执行记录"}<ChevronDown size={12} /></summary>
              <div className="gw-extra">
                {extraDirect && card.taskId && <button type="button" onClick={() => onOpenTask(card.taskId!)}>
                  <span>{card.claimedTaskPrompt || "群内任务"}</span><GroupWorkStatus state={card.status} />
                </button>}
                {extra.map(item => <button type="button" key={item.id} disabled={!onOpenAssignment && !item.taskId}
                  onClick={() => onOpenAssignment ? onOpenAssignment(item.id) : item.taskId && onOpenTask(item.taskId)}>
                  <span>{item.title}</span><GroupWorkStatus {...work.get(item)} />
                </button>)}
                {matching && <>
                  <div className="gw-runtime">
                    {card.branchName && <span><GitBranch size={12} />{card.branchName}</span>}
                    {card.round > 0 && <span>第 {card.round} 轮</span>}
                    {card.queuedInstructions > 0 && <span>排队指令 {card.queuedInstructions}</span>}
                  </div>
                  {card.progressFeed.map(item => <p key={item.id}>{item.content}</p>)}
                </>}
              </div>
            </details>}
          </div>}
        </article>;
      })}
      {idle.length > 0 && <section className="gw-idle">
        <h3>待命 <span>{idle.length}</span></h3>
        <div>{idle.map(({ card }) => <span key={card.botId} title={card.persona || card.name}>
          <BotAvatar avatar={card.avatar} size="sm" />{card.name}<span className="sr-only">等待任务派发</span>
        </span>)}</div>
      </section>}
    </div>
  </section>;
}
