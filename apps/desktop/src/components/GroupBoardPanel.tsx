import React, { useRef, useState } from "react";
import { ArrowUp, ArrowUpRight, Ban, Bot, Check, ListChecks, Loader2, Play, Plus, RotateCcw, Trash2, UserRound, X } from "lucide-react";
import { useDialogFocus } from "../lib/dialog-focus";
import { formatKeys } from "../lib/shortcuts";
import { relativeTime, type BotInfo, type GroupBoardTaskView } from "../lib/workspace-types";
import { BotAvatar } from "./BotAvatar";
import { groupBoardColumns } from "../lib/group-presentation";

const STATUS_LABEL: Record<GroupBoardTaskView["status"], string> = {
  open: "待认领",
  waiting_dependency: "等待前置任务",
  submitted: "收尾中",
  claimed: "已认领",
  pending_approval: "待审批",
  revising: "修订中",
  approved: "已通过",
  queued: "排队中",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消"
};

function taskStatusLabel(task: GroupBoardTaskView) {
  return task.planSourceId && task.status === "claimed" ? "已派发" : STATUS_LABEL[task.status];
}

const STATUS_CHIP: Record<GroupBoardTaskView["status"], string> = {
  open: "bg-active text-fg-muted",
  waiting_dependency: "bg-amber-bg text-amber",
  submitted: "bg-blue/10 text-blue",
  claimed: "bg-blue/10 text-blue",
  pending_approval: "bg-amber-bg text-amber",
  revising: "bg-amber-bg text-amber",
  approved: "bg-green-bg text-green",
  queued: "bg-active text-fg-muted",
  running: "bg-blue/10 text-blue",
  completed: "bg-green-bg text-green",
  failed: "bg-red-bg text-red",
  cancelled: "bg-active text-fg-faint"
};

const ICON_BTN = "oc-button oc-button--icon rounded-full border-0 transition-colors";
const PRIMARY_BTN = `${ICON_BTN} oc-button--primary`;

interface GroupBoardPanelProps {
  tasks: GroupBoardTaskView[];
  bots: BotInfo[];
  disabled: boolean;
  onCreate: (tasks: { title: string; instruction: string; prerequisiteId?: string; assigneeBotId?: string }[]) => Promise<void>;
  onCancel: (boardTaskId: string) => Promise<void>;
  onDelete: (boardTaskId: string) => Promise<void>;
  onReview?: (boardTaskId: string, decision: "approved" | "revising", note?: string) => Promise<void>;
  /** 让群内 Bot 各自认领一条任务并开工（发送任务板模式消息） */
  onDispatch: () => Promise<void>;
  onOpenTask: (taskId: string) => void;
}

/** 自动认领由 daemon 调度，只有仍有待认领任务时才提供手动派发。 */
export function GroupBoardPanel({ tasks, bots, disabled, onCreate, onCancel, onDelete, onReview, onDispatch, onOpenTask }: GroupBoardPanelProps) {
  const [composing, setComposing] = useState(false);
  const [title, setTitle] = useState("");
  const [instruction, setInstruction] = useState("");
  const [prerequisiteId, setPrerequisiteId] = useState("");
  const [assigneeBotId, setAssigneeBotId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const instructionRef = useRef<HTMLTextAreaElement>(null);
  const inFlight = useRef(false);
  const close = () => {
    if (inFlight.current) return;
    setComposing(false);
    setError(null);
  };
  const dialogRef = useDialogFocus({ onClose: close, enabled: composing, initialFocus: "input" });

  const botOf = new Map(bots.map((bot) => [bot.id, bot]));
  const byId = new Map(tasks.map(task => [task.id, task]));
  const predecessors = tasks.filter(task => !["failed", "cancelled"].includes(task.status));
  const assignee = botOf.get(assigneeBotId);
  const assignedUnavailable = assigneeBotId && !assignee?.enabled;
  const predecessorUnavailable = prerequisiteId && !predecessors.some(task => task.id === prerequisiteId);
  const blockedDeletion = new Set(tasks.flatMap(task => !["failed", "cancelled", "completed"].includes(task.status)
    ? task.dependencyIds ?? (task.prerequisiteId ? [task.prerequisiteId] : []) : []));
  const empty = tasks.length === 0;
  const openCount = tasks.filter((task) => task.status === "open").length;
  const completed = tasks.filter((task) => task.status === "completed").length;
  const locked = disabled || busy;
  const canPublish = !locked && !assignedUnavailable && !predecessorUnavailable && Boolean(title.trim() && instruction.trim());

  const run = async (action: () => Promise<void>) => {
    if (locked || inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  };

  const publish = () => {
    if (!canPublish) return;
    void run(async () => {
      await onCreate([{
        title: title.trim(), instruction: instruction.trim(),
        ...(assigneeBotId ? { assigneeBotId } : {}),
        ...(prerequisiteId ? { prerequisiteId } : {})
      }]);
      setAssigneeBotId("");
      setPrerequisiteId("");
      setTitle("");
      setInstruction("");
      setComposing(false);
    });
  };

  return (
    <section aria-label="群任务板" className={`gc-board min-w-0 flex min-h-0 flex-1 flex-col px-5 pb-3 ${composing ? "overflow-hidden" : "overflow-y-auto"}`}>
      <div className={empty ? "m-auto flex flex-col items-center gap-2" : "sticky top-0 z-10 flex items-center gap-2 bg-surface py-3"}>
        {!empty && (
          <span
            className="mr-auto inline-flex items-center gap-1.5 text-xs text-fg-muted tabular-nums"
            title={`已完成 ${completed} 项，共 ${tasks.length} 项`}
          >
            <ListChecks size={15} aria-hidden="true" />
            <span className="sr-only">已完成 </span>{completed} / {tasks.length}
          </span>
        )}
        {openCount > 0 && (
          <button
            type="button"
            aria-label="让 Bot 认领并开工"
            title={`让 Bot 认领并开工（${openCount} 条待认领）`}
            className="oc-button rounded-full border-0 px-2 text-xs text-fg-muted tabular-nums"
            disabled={locked}
            onClick={() => void run(onDispatch)}
          >
            <Play size={14} aria-hidden="true" />
            {openCount}
          </button>
        )}
        <button
          type="button"
          className={empty ? "group flex flex-col items-center gap-2 rounded-xl text-xs text-fg-muted disabled:opacity-50" : PRIMARY_BTN}
          aria-label="新建任务"
          aria-haspopup="dialog"
          title="新建任务"
          disabled={locked}
          onClick={() => { setError(null); setComposing(true); }}
        >
          {empty ? (
            <>
              <span className="flex size-10 items-center justify-center rounded-full bg-accent text-accent-contrast transition-opacity group-hover:opacity-90">
                <Plus size={20} aria-hidden="true" />
              </span>
              新建任务
            </>
          ) : <Plus size={17} aria-hidden="true" />}
        </button>
      </div>
      {error && !composing && <p role="alert" className="sticky top-[54px] z-10 m-0 bg-surface py-1 text-xs text-red [overflow-wrap:anywhere]">{error}</p>}

      {composing && (
        <div
          className="oc-dialog-backdrop fixed inset-0 z-[110] flex items-center justify-center p-4"
          onClick={(event) => { if (event.target === event.currentTarget) close(); }}
        >
          <div
            ref={dialogRef}
            role="dialog"
            aria-modal="true"
            aria-label="新建任务"
            className="oc-dialog-surface flex max-h-full w-full max-w-[460px] flex-col gap-3 overflow-y-auto overscroll-contain border-0 p-4 motion-safe:animate-[fadeIn_140ms_ease-out]"
          >
            <header className="flex items-center justify-between pl-1">
              <h3 className="m-0 text-sm font-semibold">新建任务</h3>
              <button type="button" title="关闭" aria-label="关闭" className={ICON_BTN} disabled={busy} onClick={close}>
                <X size={16} aria-hidden="true" />
              </button>
            </header>
            <div
              className="oc-field flex flex-col gap-2 rounded-xl border-0 px-3.5 py-3"
              onKeyDown={(event) => {
                if (event.nativeEvent.isComposing || event.key !== "Enter") return;
                if (event.metaKey || event.ctrlKey) {
                  event.preventDefault();
                  publish();
                } else if (event.target instanceof HTMLInputElement) {
                  event.preventDefault();
                  instructionRef.current?.focus();
                }
              }}
            >
              <input
                className="oc-field-inner w-full text-sm font-medium text-fg"
                aria-label="任务标题"
                placeholder="任务标题"
                maxLength={120}
                value={title}
                disabled={locked}
                onChange={(event) => setTitle(event.target.value)}
              />
              <textarea
                ref={instructionRef}
                className="oc-field-inner w-full resize-none text-[13px] leading-relaxed text-fg"
                aria-label="执行指令与交付标准"
                placeholder="执行指令与交付标准"
                rows={4}
                maxLength={8000}
                value={instruction}
                disabled={locked}
                onChange={(event) => setInstruction(event.target.value)}
              />
            </div>
            <div className="grid min-w-0 grid-cols-2 gap-2 text-xs text-fg-muted">
              <label className="min-w-0">认领成员
                <select className="oc-field mt-1 w-full truncate rounded-lg border-0 px-2 py-1.5 text-fg"
                  value={assigneeBotId} disabled={locked} onChange={event => setAssigneeBotId(event.target.value)}>
                  <option value="">空闲成员</option>
                  {assignedUnavailable && <option value={assigneeBotId} disabled>成员不可用</option>}
                  {bots.filter(bot => bot.enabled).map(bot => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
                </select>
              </label>
              <label className="min-w-0">前置任务
                <select className="oc-field mt-1 w-full truncate rounded-lg border-0 px-2 py-1.5 text-fg"
                  value={prerequisiteId} disabled={locked} onChange={event => setPrerequisiteId(event.target.value)}>
                  <option value="">无需等待</option>
                  {predecessorUnavailable && <option value={prerequisiteId} disabled>前置任务不可用</option>}
                  {predecessors.map(task => <option key={task.id} value={task.id}>
                    {task.title} · {taskStatusLabel(task)} · {task.id.slice(-6)}
                  </option>)}
                </select>
              </label>
            </div>
            {(assignedUnavailable || predecessorUnavailable) &&
              <p role="alert" className="m-0 text-xs text-red">成员或前置任务已变化，请重新选择。</p>}
            {error && <p role="alert" className="m-0 text-xs text-red [overflow-wrap:anywhere]">{error}</p>}
            <div className="flex items-center gap-1.5 pl-1 text-xs text-fg-muted">
              {assignee ? <BotAvatar avatar={assignee.avatar} size="xs" title={assignee.name} /> : <Bot size={15} aria-hidden="true" />}
              {prerequisiteId ? "前置任务成功后才派发" : assigneeBotId ? "仅指定成员可认领" : "空闲 Bot 自动认领"}
              <button
                type="button"
                className={`${PRIMARY_BTN} ml-auto size-8`}
                aria-label="发布任务"
                aria-keyshortcuts="Meta+Enter Control+Enter"
                title={`发布任务（${formatKeys("Mod+Enter")}）`}
                disabled={!canPublish}
                onClick={publish}
              >
                {busy ? <Loader2 size={16} className="motion-safe:animate-spin" aria-hidden="true" /> : <ArrowUp size={17} aria-hidden="true" />}
              </button>
            </div>
          </div>
        </div>
      )}

      {!empty && <div className="gc-lanes">
        {groupBoardColumns(tasks).map(column => (
          <section key={column.id} aria-label={column.label} data-lane={column.id}>
            <header>{column.label}<span>{column.tasks.length}</span></header>
            {!column.tasks.length && <p className="text-center text-xs text-fg-faint">暂无任务</p>}
            {column.tasks.map((task) => {
              const ownerId = task.claimedByBotId ?? task.assigneeBotId ?? task.publisher;
              const owner = botOf.get(ownerId);
              const ownerName = owner?.name ?? (ownerId === "user" ? "我" : "Bot");
              const ownerRole = task.claimedByBotId ? "认领者" : task.assigneeBotId ? "指定成员" : "发布者";
              const finished = task.status === "completed" || task.status === "failed" || task.status === "cancelled";
              const taskId = task.taskId;
              // group.board.cancel 只结算条目，不会终止关联的执行任务。
              const linked = !finished && Boolean(taskId);
              const keepSource = finished && blockedDeletion.has(task.id);
              const actionLabel = finished ? "从任务板删除" : linked ? "取消任务板条目" : "取消任务";
              return (
                <article key={task.id} aria-label={task.title} className="rounded-xl p-3 text-[12.5px] [overflow-wrap:anywhere] hover:bg-subtle/60 focus-within:bg-subtle/60">
                  <div className="flex items-center gap-1.5">
                    <h3 className="m-0 min-w-0 flex-1 text-[13px] font-semibold text-fg" title={task.title}>{task.title}</h3>
                    <span className={`shrink-0 rounded-full px-2 py-0.5 text-[11px] font-medium ${STATUS_CHIP[task.status]}`}>
                      {taskStatusLabel(task)}
                    </span>
                    {taskId && (
                      <button type="button" className={ICON_BTN} aria-label="查看任务" title="查看任务" onClick={() => onOpenTask(taskId)}>
                        <ArrowUpRight size={16} aria-hidden="true" />
                      </button>
                    )}
                    <button
                      type="button"
                      className={`${ICON_BTN} hover:text-red`}
                      title={keepSource ? "有未结束的任务依赖这份交付，暂不能删除" : linked ? "取消任务板条目，不会停止关联任务的执行" : actionLabel}
                      aria-label={actionLabel}
                      disabled={locked || keepSource}
                      onClick={() => void run(() => finished ? onDelete(task.id) : onCancel(task.id))}
                    >
                      {finished ? <Trash2 size={14} aria-hidden="true" /> : <Ban size={14} aria-hidden="true" />}
                    </button>
                  </div>
                  {!!task.dependencyIds?.length && (
                    <p className="m-0 mt-1 text-xs text-fg-muted">
                      前置任务 · {task.dependencyIds.map(id => byId.get(id)?.title ?? id).join("、")}
                    </p>
                  )}
                  {task.prerequisiteId && (
                    <p className="m-0 mt-1 truncate text-xs text-fg-muted">
                      前置：{byId.get(task.prerequisiteId)?.title ?? task.prerequisiteId}
                    </p>
                  )}
                  {task.status === "open" && task.assigneeBotId && !owner?.enabled && (
                    <p className="m-0 mt-1 text-xs text-amber">指定成员不可用，请恢复成员或取消后重新派发。</p>
                  )}
                  <p className="m-0 mt-1 leading-relaxed whitespace-pre-wrap text-fg-muted">{task.instruction}</p>
                  <div className="mt-2 flex items-center gap-2 text-[11.5px] text-fg-muted">
                    <span title={`${ownerRole}：${ownerName}`} className="inline-flex min-w-0 items-center gap-1.5">
                      {owner ? <BotAvatar avatar={owner.avatar} size="xs" /> : ownerId === "user" ? <UserRound size={13} aria-hidden="true" /> : <Bot size={13} aria-hidden="true" />}
                      <span className="truncate"><span className="sr-only">{ownerRole}：</span>{ownerName}</span>
                    </span>
                    <span className="shrink-0 text-fg-faint">{relativeTime(task.updatedAt)}</span>
                  </div>
                  {task.progress.length > 0 && (
                    <ul className="m-0 mt-2 flex list-none flex-col gap-1 p-0">
                      {task.progress.slice(-5).map((entry, idx) => (
                        <li className="text-xs leading-relaxed text-fg-muted" key={`${entry.timestamp}_${idx}`}>
                          <span className="mr-2 font-medium text-fg">{entry.phase}</span>
                          {typeof entry.percent === "number" && <span className="mr-2 tabular-nums">{entry.percent}%</span>}
                          {entry.summary}
                        </li>
                      ))}
                    </ul>
                  )}
                  {task.output && (
                    <p className="m-0 mt-2 max-h-40 overflow-y-auto leading-relaxed whitespace-pre-wrap text-fg">{task.output}</p>
                  )}
                  {task.error && !(task.status === "cancelled" && task.error === "用户取消") && (
                    <p className="m-0 mt-2 text-xs text-red">{task.error}</p>
                  )}
                  {onReview && !task.planSourceId && (task.status === "pending_approval" || task.status === "submitted") && (
                    <div className="mt-2.5 flex items-center gap-2">
                      <button
                        type="button"
                        className="inline-flex items-center gap-1 rounded-full bg-accent px-2.5 py-1 text-[11px] font-medium text-accent-contrast hover:opacity-90 disabled:opacity-50"
                        disabled={locked}
                        onClick={() => void run(() => onReview(task.id, "approved"))}
                      >
                        <Check size={11} aria-hidden="true" />
                        <span>审批通过</span>
                      </button>
                      <button
                        type="button"
                        className="oc-button oc-button--compact oc-button--subtle inline-flex items-center gap-1 px-2.5 py-1 text-[11px] text-amber"
                        disabled={locked}
                        onClick={() => void run(() => onReview(task.id, "revising", "请按群聊最新要求复核并修订"))}
                      >
                        <RotateCcw size={11} aria-hidden="true" />
                        <span>退回修订</span>
                      </button>
                    </div>
                  )}
                </article>
              );
            })}
          </section>
        ))}
      </div>}
    </section>
  );
}
