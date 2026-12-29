import { createContext, useContext, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import {
  Check, ChevronDown, CircleAlert, Eye, EyeOff, Loader2, Maximize2, Minimize2,
  Monitor, ShieldAlert, Square, X
} from "lucide-react";
import {
  actionLabels, actionsFor, actionStatus, formatActionLabel, formatAppLabel, isRemoteApproval, selectComputerActivity,
  taskLive, unfinished, type ComputerTask
} from "../../lib/computer-preview";
import type { ApprovalItem, ComputerActionEntry, TaskDetail } from "../../lib/workspace-types";
import { SettingsConfirmDialog } from "../settings/SettingsConfirmDialog";
import "./computer-preview.css";

export { formatActionLabel, formatAppLabel } from "../../lib/computer-preview";

interface ComputerUseState {
  details: Record<string, TaskDetail>;
  approvals: ApprovalItem[];
  connected: boolean;
  busy: Record<string, "approve" | "reject">;
  ensureDetail: (taskId: string, force?: boolean) => Promise<void>;
  resolve: (id: string, approved: boolean) => Promise<boolean>;
  cancel: (taskId: string) => Promise<{ cancelled: boolean }>;
}

export const ComputerUseContext = createContext<ComputerUseState | null>(null);

const iconButton = "inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-fg-muted hover:bg-hover hover:text-fg";
const smallButton = "inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs text-fg-muted hover:bg-hover hover:text-fg disabled:opacity-50";

function IconButton({ label, onClick, children }: { label: string; onClick: () => void; children: ReactNode }) {
  return <button type="button" title={label} aria-label={label} onClick={onClick} className={iconButton}>{children}</button>;
}

function clock(time: number) {
  return new Date(time).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
}

function locationLabel({ x, y, toX, toY, direction, amount }: ApprovalItem["payload"]) {
  const point = typeof x === "number" && typeof y === "number" ? ` · (${x}, ${y})` : "";
  const end = typeof toX === "number" && typeof toY === "number" ? ` → (${toX}, ${toY})` : "";
  const scroll = direction ? ` · 向${{ up: "上", down: "下", left: "左", right: "右" }[direction]} × ${amount ?? 5}` : "";
  return point + end + scroll;
}

/** 审批作为独立事实展示。不会因为某次点击与当前工具同名，就把另一条请求当作已批准。 */
export function ComputerApproval({ item }: { item: ApprovalItem }) {
  const context = useContext(ComputerUseContext);
  const reviewId = useId();
  const [reviewed, setReviewed] = useState<ApprovalItem>();
  const [error, setError] = useState(false);
  const { taskId, approvalId, actionType } = item;
  const pending = context?.approvals.find(a => a.approvalId === approvalId && a.taskId === taskId && a.actionType === actionType);
  const payload = pending?.payload ?? item.payload;
  const busy = context?.busy[approvalId];
  // A changed request must be reviewed again, even if an id is reused.
  const reviewing = !!pending && reviewed?.approvalId === pending.approvalId &&
    reviewed.taskId === pending.taskId && reviewed.actionType === pending.actionType &&
    (reviewed.payload === pending.payload || JSON.stringify(reviewed.payload) === JSON.stringify(pending.payload));
  const remote = isRemoteApproval(pending ?? item);
  const session = actionType === "computer.session";
  const payloadValid = session ? (payload.mode === "view" || payload.mode === "control") &&
    Number.isInteger(payload.durationMinutes) && Number(payload.durationMinutes) > 0 :
    actionType === "computer.type" ? typeof payload.text === "string" :
    actionType === "computer.keys" ? typeof payload.keys === "string" :
    actionType === "computer.activate" ? !!payload.bundleId && payload.bundleId === payload.frontApp :
    actionType === "computer.wait" ? Number.isInteger(payload.ms) :
    actionType === "computer.drag" ? [payload.x, payload.y, payload.toX, payload.toY].every(Number.isFinite) :
    actionType === "computer.click" || actionType === "computer.move" ? Number.isFinite(payload.x) && Number.isFinite(payload.y) :
    actionType === "computer.scroll" ? !!payload.direction : actionLabels.has(actionType);
  const decided = useRef(false);
  const submit = async (approved: boolean) => {
    if (!pending || !context?.connected || (!isRemoteApproval(pending) && context.details[taskId]?.finished) || busy || decided.current || (approved && (!reviewing || !payloadValid))) return;
    decided.current = true;
    setError(false);
    try {
      if (!(await context.resolve(approvalId, approved))) setError(true);
    } catch { setError(true); }
    finally { decided.current = false; }
  };
  const available = pending && context?.connected && (remote || !context.details[taskId]?.finished);
  const title = formatActionLabel(actionType);
  const app = payload.frontApp || (session ? "本机屏幕" : "未提供目标应用");
  const command = payload.command?.trim();
  const commandIsLabel = actionType === "computer.apps" && command === "查看授权应用及运行状态";
  return (
    <div className="oc-computer-request" data-computer-approval data-remote={remote} data-reviewing={reviewing}>
      <div className="oc-computer-title">
        <ShieldAlert size={16} aria-hidden />
        <strong>{remote ? "远程设备" : "Agent"} 请求{commandIsLabel ? command : title}</strong>
      </div>
      <div className="oc-computer-target">
        <span>{app}{locationLabel(payload)}</span>
        {session && payloadValid && <strong className="text-red">
          {payload.mode === "view" ? "仅观看屏幕" : "观看并控制屏幕"} · {payload.durationMinutes} 分钟
        </strong>}
        {!session && <span className="shrink-0">仅限一次</span>}
      </div>
      {available ? <>
        {reviewing && <div id={reviewId} className="oc-computer-review">
          <div className="oc-computer-content">
            {payload.reason && <p>{payload.reason}</p>}
            {actionType === "computer.click" && <p>{payload.button === "right" ? "右键" : payload.button === "middle" ? "中键" : "左键"}{payload.clicks === 3 ? "三击" : payload.clicks === 2 ? "双击" : "单击"}</p>}
            {actionType === "computer.wait" && payloadValid && <p>等待 {payload.ms} 毫秒</p>}
            {typeof payload.text === "string" && <div>将输入<pre dir="auto">{payload.text}</pre></div>}
            {typeof payload.keys === "string" && <div>按键<pre dir="auto">{payload.keys}</pre></div>}
            {command && !commandIsLabel && command !== title && <div>操作<pre dir="auto">{payload.command}</pre></div>}
          </div>
          <p className={payloadValid ? "oc-computer-note" : "text-red"}>{!payloadValid
            ? "缺少授权范围或操作内容，无法允许。"
            : session ? "授权期间可连续访问，无需逐次确认。" : "可切回已授权的应用。快照可能包含敏感信息。"}</p>
        </div>}
        <div className="oc-computer-actions">
          <button type="button" className="oc-button oc-button--compact" disabled={!!busy} onClick={() => void submit(false)}>
            {busy === "reject" && <Loader2 size={13} className="animate-spin" />}拒绝
          </button>
          <button type="button" className={`oc-button oc-button--compact oc-computer-review-toggle ${reviewing ? "" : "oc-button--primary"}`}
            aria-expanded={reviewing} aria-controls={reviewing ? reviewId : undefined} disabled={!!busy}
            onClick={() => setReviewed(reviewing ? undefined : pending)}>
            {reviewing ? <>收起详情<ChevronDown size={12} className="rotate-180" /></> : "查看申请"}
          </button>
          {reviewing && <button type="button" disabled={!!busy || !payloadValid}
            className="oc-button oc-button--compact oc-button--primary" onClick={() => void submit(true)}>
            {busy === "approve" ? <Loader2 size={13} className="animate-spin" /> : <Check size={13} aria-hidden />}
            {session ? "授权此会话" : "允许一次"}
          </button>}
        </div>
        {error && <div role="alert" className="text-red">审批未提交，请检查连接后重试。</div>}
      </> : <span className="text-fg-muted">{context?.connected ? "当前无待处理请求" : "连接已断开，审批不可用"}</span>}
    </div>
  );
}

/** 手机会话不属于某个对话。保留独立的审批入口，绝不把其画面作为 Agent 预览。 */
export function RemoteComputerApproval() {
  const context = useContext(ComputerUseContext);
  const requests = context?.approvals.filter(isRemoteApproval) ?? [];
  if (!context?.connected || !requests.length) return null;
  return <aside className="oc-computer-remote" aria-label="远程设备请求">
    <ComputerApproval item={requests[0]} key={requests[0].approvalId} />
    {requests.length > 1 && <div className="text-xs text-fg-muted">另有 {requests.length - 1} 项请求</div>}
  </aside>;
}

/** 授权动作附带的静态快照。没有请求屏幕、轮询、外部地址、全局最近帧或跨动作回退。 */
function Snapshot({ action }: { action: ComputerActionEntry }) {
  const [visible, setVisible] = useState(false);
  const [invalid, setInvalid] = useState(false);
  if (!action.screenshotDataUrl) return null;
  if (invalid) return <div className="py-1 text-xs text-fg-muted">快照不可用</div>;
  return <div className="my-1">
    <button type="button" className={smallButton} aria-expanded={visible} onClick={() => setVisible(!visible)}>
      {visible ? <EyeOff size={13} /> : <Eye size={13} />} {visible ? "隐藏快照" : "查看本步快照"}
      <span className="tabular-nums text-fg-faint">{clock(action.capturedAt ?? action.timestamp)}</span>
    </button>
    {visible && <div className="relative mx-auto w-fit max-w-full overflow-hidden rounded-lg bg-subtle">
      <img src={action.screenshotDataUrl} alt="本步的已授权屏幕快照" draggable={false} onError={() => setInvalid(true)}
        className="block max-h-[45vh] max-w-full object-contain" />
    </div>}
  </div>;
}

function Step({ action, live, connected }: { action: ComputerActionEntry; live: boolean; connected: boolean }) {
  const pending = live && connected && unfinished(action);
  return <div className="min-w-0 py-1">
    <div className="flex min-w-0 items-center gap-1.5 text-xs">
      {action.status === "completed" ? <Check size={14} className="shrink-0 text-green" /> :
        pending ? <Loader2 size={13} className="shrink-0 animate-spin text-fg-muted" /> :
        <CircleAlert size={13} className="shrink-0 text-red" />}
      <span className="min-w-0 flex-1 truncate">{formatActionLabel(action.actionType)} · {formatAppLabel(action.frontApp)}{locationLabel(action)}</span>
      <span className="shrink-0 text-fg-muted">{actionStatus(action, live, connected)}</span>
      <time className="shrink-0 tabular-nums text-fg-faint">{clock(action.timestamp)}</time>
    </div>
    {action.failureHint && <p className="m-0 mt-0.5 pl-5 text-xs leading-relaxed text-fg-muted">{action.failureHint}</p>}
    {action.screenshotDataUrl && <Snapshot key={action.actionId + ":" + action.capturedAt} action={action} />}
  </div>;
}

/** 只为进入可视区的历史任务补拉详情。没有电脑操作时不留下空卡片。 */
export function ComputerUseRecap({ task, round, detail }: { task: ComputerTask; round?: number; detail?: TaskDetail }) {
  const context = useContext(ComputerUseContext);
  const target = useRef<HTMLDivElement>(null);
  const [expanded, setExpanded] = useState(false);
  const state = detail ?? context?.details[task.id];
  const ensure = context?.ensureDetail;
  useEffect(() => {
    if (!context?.connected || !ensure || state?.loaded || !target.current || !window.IntersectionObserver) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) {
        observer.disconnect();
        void ensure(task.id);
      }
    });
    observer.observe(target.current);
    return () => observer.disconnect();
  }, [context?.connected, ensure, task.id, state?.loaded]);
  const actions = actionsFor(task.id, state, round);
  if (!actions.length) return state?.loaded ? null : <div ref={target} aria-hidden />;
  const live = taskLive(task.status) && !state?.finished;
  const done = actions.filter(a => a.status === "completed").length;
  const rejected = actions.filter(a => a.rejected).length;
  const failed = actions.filter(a => a.status === "failed" && !a.rejected).length;
  const pending = actions.length - done - rejected - failed;
  const inProgress = live ? actions.filter(a => unfinished(a) && a.round === (state?.computerRound ?? 1)).length : 0;
  return <details className="group/computer min-w-0 text-fg" data-computer-recap
    onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary className="flex cursor-pointer list-none flex-wrap items-center gap-1.5 py-1.5 text-xs text-fg-muted hover:text-fg">
      <Monitor size={14} /> 电脑操作 · {actions.length} 步
      {done > 0 && <span>完成 {done}</span>}
      {rejected > 0 && <span>拒绝 {rejected}</span>}
      {failed > 0 && <span className="text-red">失败 {failed}</span>}
      {pending > inProgress && <span>未完成 {pending - inProgress}</span>}
      {inProgress > 0 && <span>{context?.connected ? "处理中" : "已断开"} {inProgress}</span>}
      <ChevronDown size={12} className="group-open/computer:rotate-180" />
    </summary>
    {expanded && <div className="max-h-64 overflow-y-auto pr-1">
      {actions.map(action => <Step key={action.actionId} action={action}
        live={live && (state?.computerRound ?? 1) === action.round} connected={!!context?.connected} />)}
    </div>}
  </details>;
}

function StopTask({ taskId, context }: { taskId: string; context: ComputerUseState }) {
  const [state, setState] = useState<"idle" | "confirm" | "sending" | "waiting" | "failed">("idle");
  const stop = async () => {
    if (!context.connected || (state !== "confirm" && state !== "failed")) return;
    setState("sending");
    try { setState((await context.cancel(taskId)).cancelled ? "waiting" : "failed"); }
    catch { setState("failed"); }
  };
  const busy = state === "sending" || state === "waiting";
  return <>
    <button type="button" className={iconButton + " oc-computer-stop"} disabled={busy} aria-label="停止整个任务"
      title={busy ? "已请求停止，等待任务结束" : "停止整个任务"} onClick={() => setState("confirm")}>
      {busy ? <Loader2 size={13} className="animate-spin" /> : <Square size={12} />}
    </button>
    <SettingsConfirmDialog open={state === "confirm" || state === "sending" || state === "failed"}
      title="停止整个任务？" tone="danger" confirmLabel="确认停止" cancelLabel="返回" busy={busy}
      description="将停止整个任务，无法撤销已执行的操作。"
      onCancel={() => setState("idle")} onConfirm={() => void stop()}>
      {state === "failed" && <span role="alert" className="text-red">停止失败，请重试</span>}
    </SettingsConfirmDialog>
    {busy && <span role="status" className="sr-only">已请求停止，等待任务结束</span>}
  </>;
}

/** 只测量所属对话，不使用视口宽度猜测分屏大小。为最新一条消息保留真实的小窗高度。 */
function useConversationInset(visible: boolean) {
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const card = ref.current;
    const parent = card?.parentElement;
    if (!visible || !card || !parent || typeof ResizeObserver === "undefined") return;
    let overlay: HTMLElement | null = null;
    const measure = () => {
      const width = parent.clientWidth;
      const height = parent.clientHeight;
      const reserve = overlay && overlay.offsetWidth + card.offsetWidth + 36 > width
        ? overlay.offsetHeight + 34 : 24;
      // 已展开且占满小窗位置的执行看板优先，关闭后恢复小窗。
      const available = Math.max(0, height - reserve);
      card.style.setProperty("--oc-computer-max", available + "px");
      card.style.visibility = available < 40 ? "hidden" : "";
      parent.style.setProperty("--oc-computer-inset",
        (available >= 40 && card.offsetHeight > 0 ? Math.min(card.offsetHeight + 24, height * 0.74) : 0) + "px");
    };
    const resize = new ResizeObserver(measure);
    const sync = () => {
      const next = parent.querySelector<HTMLElement>(":scope > [data-execution-overlay]");
      if (next !== overlay) {
        if (overlay) resize.unobserve(overlay);
        overlay = next;
        if (overlay) resize.observe(overlay);
      }
      measure();
    };
    const children = new MutationObserver(sync);
    children.observe(parent, { childList: true });
    resize.observe(parent);
    resize.observe(card);
    sync();
    return () => {
      children.disconnect();
      resize.disconnect();
      parent.style.removeProperty("--oc-computer-inset");
    };
  }, [visible]);
  return ref;
}

type Mode = "minimized" | "normal" | "expanded";

export function ComputerUseMiniWindow({ tasks, openNonce = 0, inlineApprovals }: {
  tasks: ComputerTask[]; openNonce?: number; inlineApprovals?: ReadonlySet<string>;
}) {
  const context = useContext(ComputerUseContext);
  const [mode, setMode] = useState<Mode>("normal");
  const [reviewId, setReviewId] = useState<string>();
  const [openedApproval, setOpenedApproval] = useState<string>();
  const [closedId, setClosedId] = useState<string>();
  const [lastActive, setLastActive] = useState<{ taskId: string; actionId: string }>();
  const seenNonce = useRef(openNonce);
  const { pending, executing } = selectComputerActivity(tasks, context?.details ?? {}, context?.approvals ?? []);
  const request = pending[0];
  const current = request ? executing.find(action => action.taskId === request.taskId) : executing[0];
  const activeId = request?.taskId ?? current?.taskId;
  const taskId = activeId ?? reviewId ?? lastActive?.taskId;
  const task = tasks.find(t => t.id === taskId);
  const detail = taskId ? context?.details[taskId] : undefined;
  const history = taskId ? actionsFor(taskId, detail) : [];
  const identifier = taskId && JSON.stringify([taskId, request?.approvalId ?? current?.actionId ?? lastActive?.actionId]);
  const reach = tasks[0]?.id;
  useEffect(() => {
    if (openNonce === seenNonce.current) return;
    seenNonce.current = openNonce;
    setReviewId(reach);
    setOpenedApproval(request?.approvalId);
    setLastActive(undefined);
    setMode("normal");
    setClosedId(undefined);
  }, [openNonce, reach, request?.approvalId]);
  // 只短暂停留本窗口亲眼观察到的结果，不因历史回放自动弹窗。
  useEffect(() => {
    if (activeId) {
      setReviewId(undefined);
      setLastActive(current?.taskId === activeId ? { taskId: activeId, actionId: current.actionId } : undefined);
    } else if (lastActive) {
      const timer = window.setTimeout(() => setLastActive(undefined), 2500);
      return () => window.clearTimeout(timer);
    }
  }, [activeId, current?.taskId, current?.actionId, !activeId && !!lastActive]);
  const action = current ?? (lastActive ? history.find(a => a.actionId === lastActive.actionId) : history[history.length - 1]);
  const reviewingInline = request && inlineApprovals?.has(request.approvalId) && openedApproval !== request.approvalId;
  const visible = Boolean(!reviewingInline && context?.connected && task && taskId && (activeId || history.length) &&
    (!identifier || closedId !== identifier) && (request || action));
  const card = useConversationInset(visible);
  if (!visible || !context || !task || !taskId) return null;
  const close = () => { setClosedId(identifier); setReviewId(undefined); setLastActive(undefined); };
  const minimized = mode === "minimized";
  const expanded = mode === "expanded";
  const status = request ? "等待审批" : action && !reviewId ? actionStatus(action, !!activeId, true) : "操作记录";
  return (
    <aside ref={card} data-computer-preview data-mode={mode} className="oc-computer-window" aria-label="电脑操作预览"
      onKeyDown={event => {
        if (event.key !== "Escape" || event.defaultPrevented || !event.currentTarget.contains(event.target as Node)) return;
        event.stopPropagation();
        if (expanded) setMode("normal");
        else if (minimized) close();
        else setMode("minimized");
      }}>
      <header className="flex min-w-0 items-center gap-0.5">
        <button type="button" className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left text-xs text-fg hover:bg-hover"
          aria-expanded={!minimized} aria-label={minimized ? "恢复电脑操作预览" : "收起电脑操作预览"}
          onClick={() => setMode(minimized ? "normal" : "minimized")}>
          <Monitor size={14} className="shrink-0 text-fg-muted" />
          <span className="min-w-0 truncate font-medium" title={task.label}>{task.label || "电脑操作"}</span>
          <span className={request ? "shrink-0 text-amber" : "shrink-0 text-fg-muted"} role="status">{status}</span>
          {pending.length > 1 && <span className="text-amber">{pending.length}</span>}
          <ChevronDown size={12} className={minimized ? "rotate-180" : "text-fg-faint"} aria-hidden />
        </button>
        {!minimized && <>
          <IconButton label={expanded ? "还原预览" : "放大预览"} onClick={() => setMode(expanded ? "normal" : "expanded")}>
            {expanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
          </IconButton>
          {activeId && <StopTask key={taskId + ":" + (detail?.computerRound ?? 1)} taskId={taskId} context={context} />}
        </>}
        <IconButton label="关闭预览，不停止任务" onClick={close}><X size={14} /></IconButton>
      </header>
      {!minimized && <div className="min-h-0 overflow-y-auto px-1.5 py-1">
        {request ? <ComputerApproval key={request.approvalId} item={request} /> :
          action && <Step key={action.actionId} action={action} live={!!activeId} connected={context.connected} />}
        {expanded && history.length > 0 && <ComputerUseRecap key={taskId} task={task} />}
      </div>}
    </aside>
  );
}
