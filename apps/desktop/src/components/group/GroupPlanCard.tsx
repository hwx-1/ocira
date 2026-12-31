import { useMemo, useState } from "react";
import {
  Activity,
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  Compass,
  ListChecks,
  Loader2,
  MinusCircle
} from "lucide-react";
import { relativeTime, type BotInfo, type GroupBoardTaskView, type GroupMessageView } from "../../lib/workspace-types";
import { BotAvatar } from "../BotAvatar";

const COLLAPSE_THRESHOLD = 5;
const PREVIEW_LIMIT = 4;

export interface ParsedPlanStep {
  id: string;
  index: number;
  botId?: string;
  botName: string;
  title: string;
  status?: GroupBoardTaskView["status"] | string;
  taskId?: string | null;
}

const STEP_STATUS_LABEL: Record<string, string> = {
  open: "待认领",
  queued: "待执行",
  waiting_dependency: "等待前置",
  claimed: "执行中",
  running: "执行中",
  submitted: "待验收",
  pending_approval: "待审批",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消"
};

const STEP_STATUS_CLASS: Record<string, string> = {
  claimed: "bg-accent/10 text-accent",
  running: "bg-accent/10 text-accent",
  submitted: "bg-amber-bg text-amber",
  pending_approval: "bg-amber-bg text-amber",
  completed: "bg-green-bg text-green",
  failed: "bg-red-bg text-red",
  waiting_dependency: "bg-subtle text-fg-faint",
  queued: "bg-subtle text-fg-muted",
  cancelled: "bg-subtle text-fg-faint"
};

const PLAN_STATE_META: Record<string, { label: string; className: string; pulse?: boolean }> = {
  executing: { label: "执行中", className: "bg-accent/10 text-accent", pulse: true },
  reviewing: { label: "验收中", className: "bg-amber-bg text-amber", pulse: true },
  decide: { label: "待决定", className: "bg-active text-fg" },
  blocked: { label: "验收未通过", className: "bg-active text-fg" },
  paused: { label: "已暂停", className: "bg-active text-fg-muted" },
  completed: { label: "已完成", className: "bg-green-bg text-green" },
  cancelled: { label: "已取消", className: "bg-active text-fg-faint" }
};

export function isGroupPlanMessage(m: GroupMessageView): boolean {
  if (m.kind !== "text" || m.sender !== "system") return false;
  if (Array.isArray(m.meta?.planSteps) && m.meta.planSteps.length > 0) return true;
  return m.content.startsWith("总控计划 · ");
}

export function isGroupProgressMessage(m: GroupMessageView): boolean {
  if (m.kind !== "text" || m.sender !== "system") return false;
  return Array.isArray(m.meta?.planProgress?.steps) || m.content.startsWith("任务进度 · ");
}

export function isGroupSteerMessage(m: GroupMessageView): boolean {
  if (m.kind !== "text" || m.sender !== "system") return false;
  return m.meta?.planSteer === true || m.meta?.groupSteer === true;
}

function findBotByName(bots: Map<string, BotInfo>, name: string): BotInfo | undefined {
  for (const bot of bots.values()) {
    if (bot.name === name) return bot;
  }
  return undefined;
}

export function parsePlanSteps(
  message: GroupMessageView,
  boardTasks: readonly GroupBoardTaskView[],
  bots: Map<string, BotInfo>
): ParsedPlanStep[] {
  const sourceId = message.meta?.sourceMessageId;
  const liveRows = typeof sourceId === "number"
    ? boardTasks.filter((t) => t.planSourceId === sourceId)
    : [];
  const liveById = new Map(liveRows.map((row) => [row.id, row]));

  if (Array.isArray(message.meta?.planSteps) && message.meta.planSteps.length > 0) {
    // Corrections extend the same plan. Preserve the original ordering and include later steps once.
    const original = new Set(message.meta.planSteps.map(step => step.id));
    const steps = [...message.meta.planSteps, ...liveRows.filter(row => !original.has(row.id)).map(row => ({
      id: row.id, botId: row.assigneeBotId ?? "", botName: "成员", title: row.title
    }))];
    return steps.map((step, idx) => {
      const live = liveById.get(step.id);
      const botId = live?.assigneeBotId ?? (step.botId || findBotByName(bots, step.botName)?.id);
      const botName = (botId ? bots.get(botId)?.name : undefined) ?? step.botName;
      return {
        id: step.id || `step_${idx}`,
        index: idx + 1,
        botId: botId ?? undefined,
        botName,
        title: live?.title ?? step.title,
        status: live?.status,
        taskId: live?.taskId
      };
    });
  }

  if (liveRows.length > 0) {
    return liveRows.map((row, idx) => ({
      id: row.id,
      index: idx + 1,
      botId: row.assigneeBotId ?? undefined,
      botName: (row.assigneeBotId ? bots.get(row.assigneeBotId)?.name : undefined) ?? "成员",
      title: row.title,
      status: row.status,
      taskId: row.taskId
    }));
  }

  const body = message.content.replace(/^总控计划\s*·\s*/, "").trim();
  const parsed: ParsedPlanStep[] = [];
  const pattern = /([^，,]+?)「([^」]+)」/gu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const botName = match[1].replace(/^[，,\s]+/, "").trim();
    const title = match[2].trim();
    if (!botName || !title) continue;
    const bot = findBotByName(bots, botName);
    parsed.push({
      id: `parsed_${parsed.length}`,
      index: parsed.length + 1,
      botId: bot?.id,
      botName,
      title
    });
  }
  return parsed;
}

export function parseProgressSteps(
  message: GroupMessageView,
  bots: Map<string, BotInfo>
): ParsedPlanStep[] {
  const progress = message.meta?.planProgress;
  if (Array.isArray(progress?.steps)) return progress.steps.map((step, index) => ({ ...step, index: index + 1 }));
  const body = message.content.replace(/^任务进度\s*·\s*/, "").trim();
  const parsed: ParsedPlanStep[] = [];
  const pattern = /([^，,]+?)「([^」]+)」\s*([a-z_]+)?/giu;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(body)) !== null) {
    const botName = match[1].replace(/^[，,\s]+/, "").trim();
    const title = match[2].trim();
    const status = match[3]?.trim();
    if (!botName || !title) continue;
    const bot = findBotByName(bots, botName);
    parsed.push({
      id: `progress_${parsed.length}`,
      index: parsed.length + 1,
      botId: bot?.id,
      botName,
      title,
      status
    });
  }
  return parsed;
}

function StepIcon({ status, index }: { status?: string; index: number }) {
  if (status === "completed") return <CheckCircle2 size={13} className="shrink-0 text-green" />;
  if (status === "claimed" || status === "running") return <Loader2 size={13} className="shrink-0 animate-spin text-accent" />;
  if (status === "failed") return <AlertCircle size={13} className="shrink-0 text-red" />;
  if (status === "cancelled") return <MinusCircle size={13} className="shrink-0 text-fg-faint" />;
  if (status === "waiting_dependency") return <Clock size={12} className="shrink-0 text-fg-faint/80" />;
  return (
    <span className="font-code text-[10.5px] font-medium tabular-nums text-fg-faint">
      {String(index).padStart(2, "0")}
    </span>
  );
}

function selectPreviewSteps(steps: readonly ParsedPlanStep[]): ParsedPlanStep[] {
  if (steps.length <= COLLAPSE_THRESHOLD) return [...steps];
  const prioritized = steps.filter(
    (s) => s.status === "running" || s.status === "claimed" || s.status === "failed" || s.status === "pending_approval"
  );
  const picked = new Set<number>();
  for (const s of prioritized.slice(0, PREVIEW_LIMIT)) picked.add(s.index);
  for (const s of steps) {
    if (picked.size >= PREVIEW_LIMIT) break;
    picked.add(s.index);
  }
  return steps.filter((s) => picked.has(s.index));
}

export function GroupPlanCard({
  message,
  boardTasks,
  bots,
  planState,
  onOpenBoard,
  onOpenTask
}: {
  message: GroupMessageView;
  boardTasks: readonly GroupBoardTaskView[];
  bots: Map<string, BotInfo>;
  planState?: string;
  onOpenBoard?: () => void;
  onOpenTask?: (taskId: string) => void;
}) {
  const steps = useMemo(() => parsePlanSteps(message, boardTasks, bots), [message, boardTasks, bots]);
  const [fold, setFold] = useState<{ blocked: boolean; expanded: boolean }>();

  if (steps.length === 0) {
    return (
      <div className="mx-auto my-1 max-w-[85%] rounded-xl bg-active px-3.5 py-2 text-[12px] leading-5 text-fg-muted">
        {message.content}
      </div>
    );
  }

  const hasLiveStatus = steps.some((s) => Boolean(s.status));
  const doneCount = steps.filter((s) => s.status === "completed").length;
  const runningCount = steps.filter((s) => s.status === "running" || s.status === "claimed").length;
  const failedCount = steps.filter((s) => s.status === "failed").length;
  const blocked = planState === "blocked" || planState === "decide";
  const collapsible = blocked || steps.length > COLLAPSE_THRESHOLD;
  const expanded = fold?.blocked === blocked ? fold.expanded : !collapsible;
  const visibleSteps = expanded ? steps : blocked ? [] : selectPreviewSteps(steps);
  const hiddenCount = steps.length - visibleSteps.length;

  const effectiveState = hasLiveStatus
    ? (planState ?? (doneCount === steps.length ? "completed" : failedCount > 0 ? "paused" : runningCount > 0 ? "executing" : undefined))
    : undefined;
  const stateBadge = effectiveState ? PLAN_STATE_META[effectiveState] : undefined;

  return (
    <section
      aria-label={`总控计划，共 ${steps.length} 项步骤`}
      className="my-1.5 w-full overflow-hidden rounded-2xl border border-line/65 bg-subtle/30"
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3.5 py-2.5">
        <span className="inline-flex shrink-0 items-center gap-1.5 text-[12.5px] font-semibold text-fg">
          <ListChecks size={14} className="text-accent" />
          总控计划
        </span>
        {!blocked && <span className="shrink-0 text-[11px] tabular-nums text-fg-muted">
          {hasLiveStatus ? `${doneCount}/${steps.length} 已完成` : `共 ${steps.length} 项步骤`}
        </span>}
        {stateBadge && (
          <span className={`inline-flex shrink-0 items-center gap-1 rounded-full px-2 py-0.5 text-[10.5px] font-medium ${stateBadge.className}`}>
            {stateBadge.pulse && <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-current" />}
            {stateBadge.label}
          </span>
        )}
        <div className="ml-auto flex items-center gap-1.5">
          {!blocked && <span className="shrink-0 text-[10.5px] text-fg-faint">{relativeTime(message.createdAt)}</span>}
          {onOpenBoard && (
            <button
              type="button"
              className="rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-fg-muted ring-1 ring-line transition-colors hover:text-fg"
              onClick={onOpenBoard}
            >
              任务板
            </button>
          )}
          {collapsible && (
            <button
              type="button"
              aria-expanded={expanded}
              className="inline-flex items-center gap-0.5 rounded-full bg-surface px-2 py-0.5 text-[11px] font-medium text-fg-muted ring-1 ring-line transition-colors hover:text-fg"
              onClick={() => setFold({ blocked, expanded: !expanded })}
            >
              {expanded ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
              {expanded ? "收起" : blocked ? `查看 ${steps.length} 步` : "展开全部"}
            </button>
          )}
        </div>
      </div>

      {hasLiveStatus && !blocked && (
        <div className="mx-3.5 mb-2 h-[3px] overflow-hidden rounded-full bg-active">
          <div className="flex h-full w-full">
            {doneCount > 0 && (
              <div className="h-full bg-green transition-all duration-300" style={{ width: `${(doneCount / steps.length) * 100}%` }} />
            )}
            {failedCount > 0 && (
              <div className="h-full bg-red transition-all duration-300" style={{ width: `${(failedCount / steps.length) * 100}%` }} />
            )}
            {runningCount > 0 && (
              <div className="h-full animate-pulse bg-accent/55 transition-all duration-300" style={{ width: `${(runningCount / steps.length) * 100}%` }} />
            )}
          </div>
        </div>
      )}

      {visibleSteps.length > 0 && <ol className="m-0 list-none space-y-0.5 px-2 pb-2">
        {visibleSteps.map((step) => {
          const bot = step.botId ? bots.get(step.botId) : undefined;
          const statusLabel = step.status ? STEP_STATUS_LABEL[step.status] ?? step.status : null;
          const statusClass = step.status ? STEP_STATUS_CLASS[step.status] ?? "bg-subtle text-fg-muted" : "";
          const clickable = Boolean(step.taskId && onOpenTask);
          return (
            <li key={step.id}>
              <div
                role={clickable ? "button" : undefined}
                tabIndex={clickable ? 0 : undefined}
                onClick={clickable ? () => onOpenTask?.(step.taskId!) : undefined}
                onKeyDown={clickable ? (e) => {
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    onOpenTask?.(step.taskId!);
                  }
                } : undefined}
                className={`flex items-center gap-2 rounded-xl px-2 py-1.5 text-[12px] transition-colors ${
                  clickable ? "cursor-pointer hover:bg-surface/85" : "hover:bg-surface/60"
                }`}
              >
                <span className="flex w-5 shrink-0 items-center justify-center">
                  <StepIcon status={step.status} index={step.index} />
                </span>
                <span className="min-w-0 flex-1 truncate font-medium text-fg" title={step.title}>
                  {step.title}
                </span>
                <span
                  className="inline-flex max-w-[168px] shrink-0 items-center gap-1 rounded-full bg-surface/90 px-2 py-0.5 text-[11px] text-fg-muted ring-1 ring-line/60"
                  title={step.botName}
                >
                  {bot && <BotAvatar avatar={bot.avatar} size="xs" />}
                  <span className="truncate">{step.botName}</span>
                </span>
                {statusLabel && (
                  <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${statusClass}`}>
                    {statusLabel}
                  </span>
                )}
              </div>
            </li>
          );
        })}
      </ol>}

      {!blocked && collapsible && !expanded && hiddenCount > 0 && (
        <button
          type="button"
          className="flex w-full items-center justify-center gap-1 border-t border-line/50 bg-surface/40 py-1.5 text-[11.5px] font-medium text-fg-muted transition-colors hover:bg-surface/80 hover:text-fg"
          onClick={() => setFold({ blocked, expanded: true })}
        >
          <ChevronDown size={12} />
          展开其余 {hiddenCount} 项步骤
        </button>
      )}
    </section>
  );
}

export function GroupProgressCard({
  message,
  bots
}: {
  message: GroupMessageView;
  bots: Map<string, BotInfo>;
}) {
  const steps = useMemo(() => parseProgressSteps(message, bots), [message, bots]);
  const summary = message.meta?.planProgress?.summary;
  const detail = message.meta?.planProgress?.detail;
  const [expanded, setExpanded] = useState(!summary && steps.length <= COLLAPSE_THRESHOLD);

  if (steps.length === 0) {
    return (
      <div className="mx-auto my-1 max-w-[85%] rounded-xl bg-active px-3.5 py-2 text-[12px] leading-5 text-fg-muted">
        {message.content}
      </div>
    );
  }

  const collapsible = !!summary || steps.length > COLLAPSE_THRESHOLD;
  const visible = expanded ? steps : summary ? [] : steps.slice(0, PREVIEW_LIMIT);

  return (
    <section
      aria-label={`任务进度，共 ${steps.length} 项`}
      className="my-1.5 w-full overflow-hidden rounded-2xl border border-line/60 bg-subtle/25"
    >
      <div className="flex items-center gap-2 px-3.5 py-2">
        <span className="inline-flex items-center gap-1.5 text-[12px] font-semibold text-fg">
          <Activity size={13} className="text-accent" />
          任务进度
        </span>
        <span className="text-[11px] tabular-nums text-fg-muted">
          {summary ?? (steps.filter(s => s.status === "completed").length + "/" + steps.length + " 已完成")}
        </span>
        <span className="ml-auto text-[10.5px] text-fg-faint">{relativeTime(message.createdAt)}</span>
        {collapsible && (
          <button
            type="button"
            className="inline-flex items-center gap-0.5 rounded-full bg-surface px-2 py-0.5 text-[11px] text-fg-muted ring-1 ring-line hover:text-fg"
            aria-expanded={expanded}
            onClick={() => setExpanded((v) => !v)}
          >
            {expanded ? "收起" : `展开全部`}
          </button>
        )}
      </div>
      {detail && <p className="m-0 whitespace-pre-line break-words px-3.5 pb-2 text-[12px] leading-5 text-fg-muted">{detail}</p>}
      {visible.length > 0 && <ol className="m-0 list-none space-y-0.5 px-2 pb-2">
        {visible.map((step) => {
          const bot = step.botId ? bots.get(step.botId) : undefined;
          const label = step.status ? STEP_STATUS_LABEL[step.status] ?? step.status : "";
          const cls = step.status ? STEP_STATUS_CLASS[step.status] ?? "bg-subtle text-fg-muted" : "";
          return (
            <li key={step.id} className="flex items-center gap-2 rounded-xl px-2 py-1 text-[12px]">
              <span className="flex w-5 shrink-0 items-center justify-center">
                <StepIcon status={step.status} index={step.index} />
              </span>
              <span className="min-w-0 flex-1 truncate text-fg" title={step.title}>{step.title}</span>
              <span className="inline-flex max-w-[160px] shrink-0 items-center gap-1 rounded-full bg-surface/85 px-2 py-0.5 text-[11px] text-fg-muted ring-1 ring-line/50">
                {bot && <BotAvatar avatar={bot.avatar} size="xs" />}
                <span className="truncate">{step.botName}</span>
              </span>
              {label && <span className={`shrink-0 rounded-full px-1.5 py-0.5 text-[10px] font-medium ${cls}`}>{label}</span>}
            </li>
          );
        })}
      </ol>}
    </section>
  );
}

export function GroupSteerNotice({ message }: { message: GroupMessageView }) {
  return (
    <div
      role="status"
      className="my-1 flex w-full items-center gap-2 rounded-xl border border-accent/25 bg-accent/5 px-3.5 py-2 text-[12px] leading-5 text-fg-muted"
    >
      <Compass size={14} className="shrink-0 text-accent" />
      <span className="min-w-0 flex-1">{message.content}</span>
      <span className="shrink-0 text-[10.5px] text-fg-faint">{relativeTime(message.createdAt)}</span>
    </div>
  );
}
