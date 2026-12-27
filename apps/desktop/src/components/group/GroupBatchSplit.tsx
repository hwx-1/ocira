import { ComputerUseRecap } from "../visual/ComputerUseMiniWindow";
import { useEffect, useMemo, useRef, useState } from "react";
import {
  ChevronUp,
  CircleX,
  GitBranch,
  LayoutGrid,
  Loader2,
  Maximize2,
  Reply,
  ShieldAlert,
  Terminal
} from "lucide-react";
import type { GroupTaskStreamItem } from "../../hooks/useCollab";
import { extractStructuredSteps, useTaskDetailStream } from "../../hooks/useTaskDetailStream";
import { groupAnswer } from "../../lib/group-presentation";
import { GeneratedAssetCards, GeneratedAssetChip } from "../thread/GeneratedAssetCards";
import {
  relativeTime,
  type BotInfo,
  type GroupMemberState,
  type GroupMessageView,
  type WorkerInfo
} from "../../lib/workspace-types";
import {
  batchItemSummary,
  buildBatchItems,
  cleanGroupSummary,
  resolvePaneColumns,
  type GroupBatchDispatch,
  type GroupBatchItem
} from "../../lib/group-batch";
import { splitFinalAnswer } from "../thread/activity-model";
import { ActivityLog } from "../thread/ActivityLog";
import { CopyButton, Markdown } from "../thread/Markdown";
import { GroupReplyTile } from "./GroupReplyTile";
import { WorkingIndicator } from "../thread/ThreadPrimitives";
import { useGroupScroll } from "../../hooks/useGroupScroll";
import { useElementWidth } from "../../hooks/useElementWidth";
import { BotAvatar } from "../BotAvatar";

const STATE_LABEL: Record<GroupMemberState, string> = {
  idle: "空闲",
  queued: "排队中",
  running: "执行中",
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
  running: "bg-green-bg text-green",
  awaiting_approval: "bg-amber-bg text-amber",
  completed: "bg-green-bg text-green",
  failed: "bg-red-bg text-red",
  cancelled: "bg-active text-fg-muted",
  waiting_input: "bg-amber-bg text-amber",
  interrupted: "bg-active text-fg-muted"
};

export interface GroupBatchSplitProps {
  batchId: number;
  prompt: string;
  createdAt: number;
  dispatches: GroupBatchDispatch[];
  bots: Map<string, BotInfo>;
  /** 群项目目录：结论里落盘的素材按它解析成可打开 / 可预览的卡片 */
  projectPath?: string;
  streams: Record<string, GroupTaskStreamItem>;
  taskMessages: Map<string, GroupMessageView[]>;
  workers: ReadonlyMap<string, WorkerInfo>;
  /** 群消息流里仍有待处理审批的任务（可能在分屏之外，仍需在 pane 上提示） */
  pendingApprovalTaskIds: Set<string>;
  onInspectSandbox: (botId: string, workerId?: string | null) => void;
  onReply: (author: string, snippet: string, messageId: number) => void;
  onOpenTask: (taskId: string) => void;
}

function StatusChip({ status }: { status: GroupMemberState }) {
  const active = status === "running" || status === "queued" || status === "awaiting_approval";
  return (
    <span
      className={`inline-flex shrink-0 items-center gap-1 rounded-full px-1.5 py-px text-[10px] font-medium whitespace-nowrap ${
        STATE_CHIP[status] ?? STATE_CHIP.running
      }`}
    >
      {active && <Loader2 size={9} className="animate-spin" />}
      {STATE_LABEL[status] ?? status}
    </span>
  );
}

/**
 * 群聊并行协作分屏：
 * - 收起：每个 Bot 一行结果 / 当前运行进展（结果未出时展示思考与执行进度），点击卡片展开；
 * - 展开：按 Bot 分成多栏对话区，每栏独立滚动，展示结构化过程流与结论，详情可进独立沙箱。
 * 运行中默认展开，全部结束自动收起；用户手动切换后以手动状态为准。
 */
export function GroupBatchSplit({
  batchId,
  prompt,
  createdAt,
  dispatches,
  bots,
  projectPath,
  streams,
  taskMessages,
  workers,
  pendingApprovalTaskIds,
  onInspectSandbox,
  onReply,
  onOpenTask
}: GroupBatchSplitProps) {
  const items = useMemo(
    () => buildBatchItems({ dispatches, taskMessages, streams, pendingApprovalTaskIds, workers }),
    [dispatches, taskMessages, streams, pendingApprovalTaskIds, workers]
  );
  const [manualOpen, setManualOpen] = useState<boolean | null>(null);
  const [focusedBotId, setFocusedBotId] = useState<string | null>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const paneRefs = useRef(new Map<string, HTMLElement>());
  const width = useElementWidth(panelRef);

  const total = items.length;
  const runningCount = items.filter((i) => i.status === "running" || i.status === "queued").length;
  const waitingCount = items.filter((i) => i.status === "awaiting_approval" || i.status === "waiting_input").length;
  const doneCount = items.filter((i) => i.status === "completed").length;
  const failedCount = items.filter((i) => i.status === "failed").length;
  const stoppedCount = items.filter((i) => i.status === "cancelled" || i.status === "interrupted").length;
  const live = items.some((i) => !i.terminal);
  const open = manualOpen ?? live;
  const percent = total > 0 ? Math.round(((doneCount + failedCount + stoppedCount) / total) * 100) : 0;
  const columns = resolvePaneColumns(total, width);
  const panelId = `group-batch-panel-${batchId}`;

  useEffect(() => {
    if (!open || !focusedBotId) return;
    const el = paneRefs.current.get(focusedBotId);
    el?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    const timer = window.setTimeout(() => setFocusedBotId(null), 2200);
    return () => window.clearTimeout(timer);
  }, [open, focusedBotId]);

  const focusPane = (botId: string) => {
    setManualOpen(true);
    setFocusedBotId(botId);
  };

  return (
    <section
      className="my-2 w-full rounded-2xl border border-line/65 bg-subtle/25 p-2.5 sm:p-3"
      aria-label={prompt ? `多 Bot 并行协作：${prompt}` : "多 Bot 并行协作"}
    >
      <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 px-0.5">
        <span className="inline-flex shrink-0 items-center gap-1 text-[11.5px] font-semibold text-fg">
          <LayoutGrid size={12} className="text-accent" />
          并行协作
        </span>
        <span className="shrink-0 text-[11px] text-fg-faint">{total} 个 Bot</span>

        {runningCount > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line/60 bg-surface px-1.5 py-px text-[10px] font-medium text-fg-muted">
            <Loader2 size={9} className="animate-spin text-blue" />
            {runningCount} 进行中
          </span>
        )}
        {waitingCount > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-amber/30 bg-amber-bg/50 px-1.5 py-px text-[10px] font-medium text-amber">
            <span className="h-1.5 w-1.5 rounded-full bg-amber" />
            {waitingCount} 待处理
          </span>
        )}
        {doneCount > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-line/60 bg-surface px-1.5 py-px text-[10px] font-medium text-fg-muted">
            <span className="h-1.5 w-1.5 rounded-full bg-green" />
            {doneCount} 已完成
          </span>
        )}
        {failedCount > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-red/25 bg-red-bg/50 px-1.5 py-px text-[10px] font-medium text-red">
            <span className="h-1.5 w-1.5 rounded-full bg-red" />
            {failedCount} 失败
          </span>
        )}
        {stoppedCount > 0 && (
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-active px-1.5 py-px text-[10px] font-medium text-fg-muted">
            {stoppedCount} 已停止
          </span>
        )}
        {live && <span className="shrink-0 text-[10.5px] tabular-nums text-fg-faint">{percent}%</span>}

        <span className="ml-auto shrink-0 text-[10.5px] text-fg-faint">{relativeTime(createdAt)}</span>
        <button
          type="button"
          className="inline-flex shrink-0 items-center gap-1 rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-fg-muted ring-1 ring-line transition-colors hover:text-fg hover:ring-line-strong"
          aria-expanded={open}
          aria-controls={panelId}
          title={open ? "收起为结果速览" : "展开每个 Bot 的独立对话区与完整进度"}
          onClick={() => {
            setManualOpen(!open);
            setFocusedBotId(null);
          }}
        >
          {open ? <ChevronUp size={11} /> : <Maximize2 size={11} />}
          {open ? "收起分屏" : "展开分屏"}
        </button>
      </div>

      <div
        className="mt-2 mb-2.5 h-[3px] w-full overflow-hidden rounded-full bg-active"
        role="progressbar"
        aria-label="并行任务处理进度"
        aria-valuetext={`已结束 ${doneCount + failedCount + stoppedCount}/${total}，其中 ${doneCount} 项完成`}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={percent}
      >
        <div className="flex h-full w-full">
          {doneCount > 0 && (
            <div className="h-full bg-green transition-all duration-300" style={{ width: `${(doneCount / total) * 100}%` }} />
          )}
          {failedCount > 0 && (
            <div className="h-full bg-red transition-all duration-300" style={{ width: `${(failedCount / total) * 100}%` }} />
          )}
          {stoppedCount > 0 && (
            <div className="h-full bg-fg-faint/65 transition-all duration-300" style={{ width: `${(stoppedCount / total) * 100}%` }} />
          )}
          {(runningCount > 0 || waitingCount > 0) && (
            <div
              className="h-full animate-pulse bg-accent/25 transition-all duration-300"
              style={{ width: `${((runningCount + waitingCount) / total) * 100}%` }}
            />
          )}
        </div>
      </div>

      <div ref={panelRef} id={panelId}
        onWheelCapture={event => {
          if (live && open && event.deltaY < 0 && manualOpen === null) setManualOpen(true);
        }}>
        {open ? (
          <div
            className="grid items-stretch gap-2.5"
            style={{ gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))` }}
          >
            {items.map((item) => (
              <BatchPane
                key={item.taskId || item.botId}
                item={item}
                bot={bots.get(item.botId)}
                projectPath={projectPath}
                focused={focusedBotId === item.botId}
                onRegister={(el) => {
                  if (el) paneRefs.current.set(item.botId, el);
                  else paneRefs.current.delete(item.botId);
                }}
                onInspect={() => onInspectSandbox(item.botId, item.workerId)}
                onReply={onReply}
                onOpenTask={onOpenTask}
              />
            ))}
          </div>
        ) : (
          <div className={`grid gap-2 ${total === 1 ? "grid-cols-1" : "grid-cols-1 sm:grid-cols-2"}`}>
            {items.map((item) => (
              <CollapsedTile
                key={item.taskId || item.botId}
                item={item}
                bot={bots.get(item.botId)}
                onExpand={() => focusPane(item.botId)}
              />
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

function CollapsedTile({
  item,
  bot,
  onExpand
}: {
  item: GroupBatchItem;
  bot?: BotInfo;
  onExpand: () => void;
}) {
  const name = bot?.name ?? item.botName;
  const detail = useTaskDetailStream(!item.result && item.status === "completed" ? item.taskId : null);
  const resultFallback = useMemo(() => {
    if (item.result || item.status !== "completed") return "";
    const { steps } = extractStructuredSteps(detail);
    return cleanGroupSummary(splitFinalAnswer(steps).finalText);
  }, [detail, item.result, item.status]);
  const summary = batchItemSummary(item) || resultFallback;
  const { body, assets } = groupAnswer(item.result || resultFallback);
  const assetCount = assets.length;
  const stepPercent = item.steps.length > 0 ? Math.round((item.completedSteps / item.steps.length) * 100) : 0;
  const tone =
    item.status === "awaiting_approval"
      ? "bg-amber-bg/40 ring-amber-border/70 hover:bg-amber-bg/60"
      : item.status === "failed"
        ? "bg-red-bg/30 ring-red/15 hover:bg-red-bg/45"
        : "bg-surface/70 ring-line/50 hover:bg-surface hover:ring-line-strong";

  return (
    <GroupReplyTile
      body={item.terminal ? body : ""}
      onExpand={onExpand}
      title={`展开分屏查看「${name}」的完整过程与结论`}
      label={`展开查看 ${name} 的工作进度：${item.currentLabel}`}
      tone={tone}
    >
      <span className="flex min-w-0 items-center gap-1.5">
        <BotAvatar avatar={bot?.avatar} size="sm" />
        <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-fg" title={name}>
          {name}
        </span>
        <StatusChip status={item.status} />
        <Maximize2
          size={10}
          className="shrink-0 text-fg-faint opacity-0 transition-opacity group-hover/tile:opacity-100"
        />
      </span>
      {summary && (
        <span className="flex min-w-0 items-start gap-1.5">
          {(item.status === "running" || item.status === "queued") && (
            <Loader2 size={11} className="mt-[3px] shrink-0 animate-spin text-green" />
          )}
          {item.status === "awaiting_approval" && (
            <span className="mt-[5px] h-1.5 w-1.5 shrink-0 rounded-full bg-amber" />
          )}
          <span className="line-clamp-2 min-w-0 text-[11.5px] leading-[1.55] text-fg-muted">{summary}</span>
        </span>
      )}
      {item.steps.length > 0 && (
        <span className="flex min-w-0 items-center gap-1.5 pt-0.5">
          <span className="shrink-0 text-[10px] tabular-nums text-fg-faint">
            步骤 {item.completedSteps}/{item.steps.length}
          </span>
          {stepPercent > 0 && (
            <span className="h-1 w-14 shrink-0 overflow-hidden rounded-full bg-active">
              <span
                className={`block h-full rounded-full transition-all duration-300 ${
                  item.status === "failed" ? "bg-red" : "bg-green"
                }`}
                style={{ width: `${stepPercent}%` }}
              />
            </span>
          )}
        </span>
      )}
      {assetCount > 0 && (
        <span className="flex min-w-0 items-center gap-1 pt-0.5">
          <GeneratedAssetChip count={assetCount} />
          <span className="shrink-0 text-[10px] text-fg-faint">展开可预览 / 打开</span>
        </span>
      )}
    </GroupReplyTile>
  );
}

function BatchPane({
  item,
  bot,
  projectPath,
  focused,
  onRegister,
  onInspect,
  onReply,
  onOpenTask
}: {
  item: GroupBatchItem;
  bot?: BotInfo;
  projectPath?: string;
  focused: boolean;
  onRegister: (el: HTMLElement | null) => void;
  onInspect: () => void;
  onReply: (author: string, snippet: string, messageId: number) => void;
  onOpenTask: (taskId: string) => void;
}) {
  const name = bot?.name ?? item.botName;
  const detail = useTaskDetailStream(item.taskId);
  const structured = useMemo(() => extractStructuredSteps(detail), [detail]);
  const split = useMemo(() => splitFinalAnswer(structured.steps), [structured.steps]);
  const live = !item.terminal;
  const processSteps = live ? structured.steps : split.processSteps;
  const cleanResult = cleanGroupSummary(item.result);
  const summary = live && processSteps.length > 0 ? "" : cleanResult || (!live ? cleanGroupSummary(split.finalText) : "");
  // 结论里带「已生成素材」清单时，摘出来渲染成可打开 / 可预览的卡片
  const { body: summaryBody, assets: summaryAssets } = groupAnswer(summary);
  const { ref, bodyRef } = useGroupScroll(live);
  const stepPercent = item.steps.length > 0 ? Math.round((item.completedSteps / item.steps.length) * 100) : 0;

  return (
    <article
      ref={onRegister}
      aria-label={`${name} 的工作进度`}
      className={`flex min-w-0 flex-col overflow-hidden rounded-xl bg-surface transition-colors ${
        focused ? "ring-2 ring-accent" : "ring-1 ring-line/60"
      }`}
    >
      <header className="flex min-w-0 items-center gap-1.5 px-2.5 pt-2 pb-1">
        <BotAvatar avatar={bot?.avatar} size="sm" title={name} />
        <span className="min-w-0 flex-1 truncate text-[12px] font-semibold text-fg" title={name}>
          {name}
        </span>
        <StatusChip status={item.status} />
        {item.workerId && (
          <button
            type="button"
            className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-fg-faint transition-colors hover:bg-hover hover:text-fg"
            title="在独立沙箱中查看完整运行过程、思考与代码变更"
            aria-label={`打开 ${name} 的沙箱详情`}
            onClick={onInspect}
          >
            <Terminal size={12} />
          </button>
        )}
      </header>

      {(item.steps.length > 0 || item.branch) && (
        <div className="flex min-w-0 flex-wrap items-center gap-x-1.5 gap-y-0.5 px-2.5 pb-1.5 text-[10px] text-fg-faint">
          {item.steps.length > 0 && (
            <span className="inline-flex shrink-0 items-center gap-1 tabular-nums">
              步骤 {item.completedSteps}/{item.steps.length}
              {stepPercent > 0 && (
                <span className="h-1 w-10 overflow-hidden rounded-full bg-active">
                  <span
                    className={`block h-full rounded-full transition-all duration-300 ${
                      item.status === "failed" ? "bg-red" : "bg-green"
                    }`}
                    style={{ width: `${stepPercent}%` }}
                  />
                </span>
              )}
            </span>
          )}
          {item.branch && (
            <span
              className="inline-flex min-w-0 max-w-[150px] items-center gap-0.5 rounded-full bg-subtle px-1.5 py-px font-code"
              title={item.branch}
            >
              <GitBranch size={9} className="shrink-0" />
              <span className="truncate">{item.branch.replace(/^myagent\//, "")}</span>
            </span>
          )}
          {typeof item.changedFiles === "number" && item.changedFiles > 0 && (
            <span className="shrink-0">· {item.changedFiles} 文件</span>
          )}
        </div>
      )}

      <div ref={ref} className="min-h-[96px] max-h-[380px] flex-1 overflow-y-auto px-2.5 pb-2">
        <div ref={bodyRef}>
          {processSteps.length > 0 && (
            <ActivityLog
              steps={processSteps}
              live={item.status === "running"}
              mode="codex"
              keyPrefix={item.taskId}
              onOpenChanges={onInspect}
            />
          )}

          {item.status === "running" && processSteps.length === 0 && (
            <div className="pt-0.5">
              <WorkingIndicator label={item.currentLabel} />
            </div>
          )}

          {item.status === "queued" && (
            <p className="m-0 flex items-center gap-1.5 pt-1 text-[11.5px] leading-[1.6] text-fg-muted">
              <Loader2 size={11} className="shrink-0 animate-spin text-fg-faint" />
              排队中，等待空闲 worker…
            </p>
          )}

          {item.status === "awaiting_approval" && (
            <div className="mt-1.5 flex items-start gap-1.5 rounded-lg bg-amber-bg/70 px-2.5 py-2 text-[11.5px] leading-[1.6] text-amber">
              <ShieldAlert size={13} className="mt-0.5 shrink-0" />
              <span>等待人工审批后继续执行，审批卡片在下方消息流中。</span>
            </div>
          )}

          {item.status === "waiting_input" && (
            <div className="mt-1.5 flex items-start gap-1.5 rounded-lg bg-amber-bg/70 px-2.5 py-2 text-[11.5px] leading-[1.6] text-amber">
              <ShieldAlert size={13} className="mt-0.5 shrink-0" />
              <span>等待你的回答。可在对话区选答，也可打开任务详情查看问题。</span>
            </div>
          )}

          {processSteps.length === 0 && !live && !summary && item.status !== "failed" && (
            <p className="m-0 pt-1 text-[11.5px] leading-[1.6] text-fg-faint">
              没有可展示的过程记录，可打开沙箱查看完整日志。
            </p>
          )}

          {summary && (
            <div
              className={`rounded-lg px-2.5 py-2 ${processSteps.length > 0 ? "mt-2.5 bg-subtle/50" : "mt-0.5"}`}
            >
              {summaryBody.trim() && (
                <Markdown text={summaryBody} className="text-[12.5px] leading-[1.65] text-fg" />
              )}
              {summaryAssets.length > 0 && (
                <div className={summaryBody.trim() ? "mt-2" : ""}>
                  <GeneratedAssetCards assets={summaryAssets} projectPath={projectPath} variant="compact" />
                </div>
              )}
            </div>
          )}

          {item.taskId && <ComputerUseRecap task={{ id: item.taskId, status: item.status }} detail={detail} />}
          {item.status === "failed" && (
            <div
              className={`flex items-start gap-1.5 rounded-lg bg-red-bg/60 px-2.5 py-2 text-[11.5px] leading-[1.6] text-red ${
                summary ? "mt-1.5" : "mt-1"
              }`}
            >
              <CircleX size={13} className="mt-0.5 shrink-0" />
              <span className="min-w-0 break-words">{item.error || item.currentLabel}</span>
            </div>
          )}
        </div>
      </div>

      {(item.taskId || item.resultMessageId !== undefined) && (
        <footer className="mt-auto flex min-w-0 flex-wrap items-center gap-1 border-t border-line/50 px-2.5 py-1.5">
          {!live && summaryBody.trim() && <CopyButton text={summaryBody} label="复制" className="px-1 py-0.5" />}
          {item.resultMessageId !== undefined && (
            <button
              type="button"
              className="inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10.5px] text-fg-faint transition-colors hover:bg-hover hover:text-fg"
              onClick={() => onReply(name, (summary || item.result || item.currentLabel).slice(0, 120), item.resultMessageId!)}
            >
              <Reply size={10} /> 引用接力
            </button>
          )}
          {item.status === "failed" && item.workerId && (
            <button
              type="button"
              className="inline-flex shrink-0 items-center gap-0.5 rounded px-1.5 py-0.5 text-[10.5px] font-medium text-amber transition-colors hover:bg-amber-bg/60"
              title="查看并恢复该 Bot 沙箱工作树中保留的代码草稿"
              onClick={onInspect}
            >
              <GitBranch size={10} /> 检视沙箱草稿
            </button>
          )}
          <button
            type="button"
            className="ml-auto inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-0.5 text-[10.5px] text-fg-faint transition-colors hover:bg-hover hover:text-fg"
            title="打开该 Bot 的任务线程"
            onClick={() => onOpenTask(item.taskId)}
          >
            任务详情
          </button>
        </footer>
      )}
    </article>
  );
}
