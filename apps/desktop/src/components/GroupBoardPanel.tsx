import { ChoiceField } from "./Controls";
import React, { useEffect, useId, useMemo, useRef, useState } from "react";
import { CircleCheck, CircleDashed, ShieldAlert, ArrowUp, ArrowUpRight, Ban, Bot, Check, ListChecks, Loader2, Play, Plus, RotateCcw, Trash2, ChevronRight, Columns3, List, Link2, X } from "lucide-react";
import { useDialogFocus } from "../lib/dialog-focus";
import { formatKeys } from "../lib/shortcuts";
import { relativeTime, type BotInfo, type GroupBoardTaskView } from "../lib/workspace-types";
import { BotAvatar } from "./BotAvatar";
import { groupBoardColumns } from "../lib/group-presentation";
import { countOpenBoardTasks } from "../lib/group-board-state";

import { boardClosed, boardDependencies, boardOwner, reportedPercent, reportPhase, workIndex, workTone, type WorkSignals } from "../lib/group-work";
import { GroupWorkStatus } from "./group/GroupWorkStatus";
import { SettingsConfirmDialog } from "./settings/SettingsConfirmDialog";

const ICON_BTN = "oc-button oc-button--icon rounded-full border-0 transition-colors";
const PRIMARY_BTN = `${ICON_BTN} oc-button--primary`;

interface GroupBoardPanelProps extends WorkSignals {
  focusBoardId?: string;
  onOpenMember?: (botId: string) => void;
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
export function GroupBoardPanel({ tasks, bots, disabled, onCreate, onCancel, onDelete, onReview, onDispatch, onOpenTask,
  streams, statuses, approvalTaskIds, onOpenMember, focusBoardId }: GroupBoardPanelProps) {
  const [layout, setLayout] = useState<"list" | "columns">("list");
  const [confirm, setConfirm] = useState<GroupBoardTaskView>();
  const viewId = useId();
  const body = useRef<HTMLDivElement>(null);
  const [selected, setSelected] = useState(focusBoardId);
  const work = useMemo(() => workIndex(tasks, { streams, statuses, approvalTaskIds }),
    [tasks, streams, statuses, approvalTaskIds]);
  const locate = (id: string) => {
    const row = Array.from(body.current?.querySelectorAll("article") ?? []).find(item => item.dataset.id === id);
    const details = row?.querySelector("details");
    if (!row || !details) return;
    setSelected(id);
    details.open = true;
    details.querySelector("summary")?.focus({ preventScroll: true });
    row.scrollIntoView({ block: "nearest" });
  };
  useEffect(() => {
    if (focusBoardId) locate(focusBoardId);
  }, [focusBoardId]);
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
  const byId = work.byId;
  const predecessors = tasks.filter(task => !["failed", "cancelled"].includes(task.status));
  const assignee = botOf.get(assigneeBotId);
  const assignedUnavailable = assigneeBotId && !assignee?.enabled;
  const predecessorUnavailable = prerequisiteId && !predecessors.some(task => task.id === prerequisiteId);
  const blockedDeletion = new Set(tasks.flatMap(task => boardClosed(task) ? [] : boardDependencies(task)));
  const target = confirm && byId.get(confirm.id);
  const stale = confirm && (!target || target.taskId !== confirm.taskId || target.status !== confirm.status ||
    target.title !== confirm.title || (boardClosed(target) && blockedDeletion.has(target.id)));
  const empty = tasks.length === 0;
  const openCount = countOpenBoardTasks(tasks);
  const completed = tasks.filter((task) => task.status === "completed").length;
  const columns = groupBoardColumns(tasks);
  // Execution approval can pause a running board item without changing its persisted status.
  const active = columns.find(column => column.id === "active");
  const review = columns.find(column => column.id === "review");
  if (active && review) {
    const needsReply = (t: GroupBoardTaskView) => workTone(work.get(t).state) === "attention";
    review.tasks.push(...active.tasks.filter(needsReply));
    active.tasks = active.tasks.filter(task => !needsReply(task));
  }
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
    <section aria-label="群任务板" className="gw-scroll">
      <div className={empty ? "gw-empty" : "gw-content"} data-layout={layout}>
      <div className={empty ? "m-auto" : "gw-top"}>
        {!empty && <>
          <h2>任务板</h2>
          <span className="gw-count" title={`已完成 ${completed} 项，共 ${tasks.length} 项`}>
            <ListChecks size={15} aria-hidden="true" /> 已完成 {completed} / {tasks.length}
          </span>
          <div className="gw-layout" role="radiogroup" aria-label="任务视图">
            {(["list", "columns"] as const).map(view => {
              const label = view === "list" ? "列表" : "看板";
              return <label key={view} title={label}>
                <input type="radio" name={viewId} value={view} checked={layout === view}
                  onChange={() => setLayout(view)} aria-label={label} />
                {view === "list" ? <List size={15} /> : <Columns3 size={15} />}
              </label>;
            })}
          </div>
        </>}
        {openCount > 0 && (
          <button
            type="button"
            aria-label="让 Bot 认领并开工"
            title={`让 Bot 认领并开工（${openCount} 条待认领）`}
            className="gw-dispatch"
            disabled={locked}
            onClick={() => void run(onDispatch)}
          >
            <Play size={14} aria-hidden="true" />
            派发 {openCount}
          </button>
        )}
        <button
          type="button"
          className={empty ? "group flex flex-col items-center gap-2 rounded-xl text-xs text-fg-muted disabled:opacity-50" : "gw-create"}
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
          ) : <><Plus size={15} aria-hidden="true" /><span>新建任务</span></>}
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
                <ChoiceField className="oc-field mt-1 w-full truncate rounded-lg border-0 px-2 py-1.5 text-fg"
                  value={assigneeBotId} disabled={locked}
                  options={[
                    ["", "空闲成员"],
                    ...(assignedUnavailable ? [[assigneeBotId, "成员不可用", true] as const] : []),
                    ...bots.filter(bot => bot.enabled).map(bot => [bot.id, bot.name] as const)
                  ]}
                  onChange={setAssigneeBotId} />
              </label>
              <label className="min-w-0">前置任务
                <ChoiceField className="oc-field mt-1 w-full truncate rounded-lg border-0 px-2 py-1.5 text-fg"
                  value={prerequisiteId} disabled={locked}
                  options={[
                    ["", "无需等待"],
                    ...(predecessorUnavailable ? [[prerequisiteId, "前置任务不可用", true] as const] : []),
                    ...predecessors.map(task => [task.id, `${task.title} · ${work.get(task).label} · ${task.id.slice(-6)}`] as const)
                  ]}
                  onChange={setPrerequisiteId} />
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

      {!empty && <div className="gw-lanes" ref={body}>
        {columns.map(column => {
          if (layout === "list" && !column.tasks.length) return null;
          const Icon = column.id === "ready" ? CircleDashed : column.id === "active" ? Loader2 :
            column.id === "review" ? ShieldAlert : CircleCheck;
          return <section key={column.id} aria-label={column.label} data-lane={column.id}>
            <h3><Icon size={14} aria-hidden />{column.label}<span>{column.tasks.length}</span></h3>
            {!column.tasks.length && <p className="gw-none">暂无任务</p>}
            {column.tasks.sort(work.compare).map(task => {
              const ownerId = boardOwner(task);
              const owner = ownerId ? botOf.get(ownerId) : undefined;
              const ownerName = owner ? owner.name : ownerId ? "已移出群的成员" : "未分配";
              const ownerLabel = (task.claimedByBotId ? "认领者：" : "指定成员：") + ownerName;
              const avatar = <>{owner ? <BotAvatar avatar={owner.avatar} size="xs" /> : <Bot size={14} />}
                <span>{ownerName}</span></>;
              const finished = boardClosed(task);
              const taskId = task.taskId;
              const keepSource = finished && blockedDeletion.has(task.id);
              const actionLabel = finished ? "从任务板删除" : taskId ? "取消任务板条目" : "取消任务";
              const dependencies = boardDependencies(task);
              const activity = work.get(task);
              const canReview = onReview && !task.planSourceId && (task.status === "pending_approval" || task.status === "submitted");
              const unavailable = task.status === "open" && task.assigneeBotId && !owner?.enabled;
              return <article key={task.id} aria-label={task.title} data-id={task.id} data-selected={selected === task.id || undefined}>
                <div className="gw-board-row">
                  <details className="gw-expander" onToggle={event => {
                    if (!event.currentTarget.open && selected === task.id) setSelected(undefined);
                  }}>
                    <summary>
                      <ChevronRight size={14} aria-hidden="true" />
                      <span className="gw-subject">
                        <strong title={task.title}>{task.title}</strong>
                        {unavailable ? <span data-tone="attention">指定成员不可用，请恢复成员或取消后重新派发。</span>
                          : activity.detail && <span data-tone={workTone(activity.state)} title={activity.detail}>{activity.detail}</span>}
                      </span>
                    </summary>
                    <div className="gw-description">
                      <h4>任务要求</h4>
                      <p>{task.instruction}</p>
                      {dependencies.length > 0 && <div className="gw-predecessors">
                        <span className="sr-only">{task.dependencyIds?.length ? "前置任务 · " : "前置："}{dependencies.map(id => byId.get(id)?.title ?? id).join("、")}</span>
                        <h4>前置任务</h4>
                        {dependencies.map(id => {
                          const source = byId.get(id);
                          return source ? <button type="button" key={id} onClick={() => locate(id)}>
                            <Link2 size={13} /><span>{source.title}</span><GroupWorkStatus {...work.get(source)} />
                          </button> : <span key={id}>未找到前置任务 · {id}</span>;
                        })}
                      </div>}
                      {task.progress?.length > 0 && <>
                        <h4>最近进度</h4>
                        <ul>{task.progress.slice(-5).map((entry, idx) => (
                          <li key={entry.timestamp + "_" + idx}>
                            {entry.phase && reportPhase(entry.phase) !== entry.summary && <span>{reportPhase(entry.phase)}</span>}
                            {reportedPercent(entry.percent) != null && <small>{reportedPercent(entry.percent)}%</small>}
                            {entry.summary}
                          </li>
                        ))}</ul>
                      </>}
                      {task.output && <><h4>交付结果</h4><p>{task.output}</p></>}
                      {task.error && !(task.status === "cancelled" && task.error === "用户取消") &&
                        <p className="text-red">{task.error}</p>}
                      <small>发布者 · {task.publisher === "user" ? "我" : botOf.get(task.publisher)?.name ?? task.publisher}</small>
                    </div>
                  </details>
                  {owner && onOpenMember ?
                    <button className="gw-owner" type="button" title={ownerLabel} onClick={() => onOpenMember(owner.id)}>
                      {avatar}
                    </button> :
                    <span className="gw-owner" title={ownerId ? ownerLabel : undefined}>{avatar}</span>}
                  <GroupWorkStatus {...activity} />
                  <span className="gw-time">{relativeTime(task.updatedAt)}</span>
                  <div className="gw-commands">
                    {taskId && <button type="button" className={ICON_BTN} aria-label="查看任务" title="查看任务" onClick={() => onOpenTask(taskId)}>
                      <ArrowUpRight size={15} aria-hidden="true" />
                    </button>}
                    <button type="button" className={ICON_BTN}
                      title={keepSource ? "有未结束的任务依赖这份交付，暂不能删除" :
                        taskId && !finished ? "取消任务板条目，不会停止关联任务的执行" : actionLabel}
                      aria-label={actionLabel} disabled={locked || keepSource} onClick={() => setConfirm(task)}>
                      {finished ? <Trash2 size={14} aria-hidden="true" /> : <Ban size={14} aria-hidden="true" />}
                    </button>
                  </div>
                </div>
                {canReview && <div className="gw-review">
                  <button type="button" disabled={locked}
                    onClick={() => void run(() => onReview(task.id, "revising", "请按群聊最新要求复核并修订"))}>
                    <RotateCcw size={13} />退回修订
                  </button>
                  <button type="button" disabled={locked} className="gw-create"
                    onClick={() => void run(() => onReview(task.id, "approved"))}>
                    <Check size={14} />审批通过
                  </button>
                </div>}
              </article>;
            })}
          </section>;
        })}
      </div>}
      {confirm && <SettingsConfirmDialog open tone="danger" busy={busy}
        title={boardClosed(confirm) ? "从任务板删除？" : confirm.taskId ? "取消任务板条目？" : "取消任务？"}
        confirmLabel={boardClosed(confirm) ? "删除" : "确认取消"} cancelLabel="返回"
        description={<>{confirm.title}<br />{stale ? "任务状态已变化，请返回重新查看。" :
          boardClosed(confirm) ? "此条目将从任务板移除，无法恢复。" :
          confirm.taskId ? "仅取消任务板条目，不会停止关联任务的执行。" : "取消后将不再派发此任务。"}</>}
        confirmDisabled={locked || stale}
        onCancel={() => setConfirm(undefined)}
        onConfirm={() => {
          if (locked || stale) return;
          setConfirm(undefined);
          void run(() => boardClosed(confirm) ? onDelete(confirm.id) : onCancel(confirm.id));
        }} />}
      </div>
    </section>
  );
}
