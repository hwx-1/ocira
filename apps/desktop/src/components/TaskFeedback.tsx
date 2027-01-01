import { useCallback, useEffect, useState } from "react";
import { displayTaskTitle, type EngineSettings } from "@myagent/protocol-sdk";
import { CheckCircle2, CircleHelp, CirclePause, CircleSlash, CircleX, Clock3, Loader2, ShieldAlert, X } from "lucide-react";
import { daemonRpc } from "../lib/daemon-rpc";
import { useI18n } from "../lib/i18n";
import type { TaskSummary } from "../lib/workspace-types";

type State = TaskSummary["status"] | "approval" | "not_executed" | "blocked" | "reported";

export function taskFeedbackState(task: Pick<TaskSummary, "status" | "gitOutcome">, needsApproval = false): State {
  if (needsApproval) return "approval";
  if (task.status !== "completed" || !task.gitOutcome || task.gitOutcome === "executed") return task.status;
  return task.gitOutcome === "approval" ? "not_executed" : task.gitOutcome;
}

const states = {
  approval: ["待审批", "Approval required", "warning", ShieldAlert, "去审批", "Review"],
  not_executed: ["计划未执行", "Plan not run", "neutral", CirclePause, "查看计划", "View plan"],
  blocked: ["操作受阻", "Blocked", "warning", ShieldAlert, "查看原因", "View details"],
  reported: ["已回复", "Replied", "neutral", CheckCircle2, "查看回复", "View reply"],
  waiting_input: ["待回复", "Needs input", "warning", CircleHelp, "去回复", "Respond"],
  queued: ["排队中", "Queued", "neutral", Clock3],
  running: ["执行中", "Running", "running", Loader2],
  completed: ["已完成", "Completed", "success", CheckCircle2, "查看结果", "View result"],
  failed: ["执行失败", "Failed", "danger", CircleX, "查看原因", "View error"],
  cancelled: ["已取消", "Cancelled", "neutral", CircleSlash],
  interrupted: ["已中断", "Interrupted", "warning", CirclePause]
} as const;

export function TaskState({ status, compact, unread, onInspect }: {
  status: State; compact?: boolean; unread?: boolean; onInspect?: () => void;
}) {
  const en = useI18n().lang === "en";
  const state = states[status];
  const Icon = state[3];
  const label = state[en ? 1 : 0];
  const action = state[en ? 5 : 4];
  const icon = <Icon size={compact ? 13 : 15} aria-hidden className={status === "running" ? "animate-spin" : undefined} />;
  if (compact) {
    const text = label + (unread ? (en ? " · Unread" : " · 未读") : "");
    return <span className="oc-status oc-task-marker" data-tone={state[2]} data-unread={!!unread}
      role="img" title={text} aria-label={text}>{icon}</span>;
  }
  return <span role="status" aria-atomic="true" className="oc-status oc-thread-status" data-tone={state[2]}>
    {action && onInspect ? <button type="button" onClick={onInspect} title={action} aria-label={label + " · " + action}>
      {icon}<span>{label}</span>
    </button> : <>{icon}<span>{label}</span></>}
  </span>;
}

/** Hidden threads still need a visible signal. A review outranks an unread result. */
export function priorityThread(tasks: TaskSummary[], approvals: ReadonlySet<string>, unread?: ReadonlySet<string>) {
  return tasks.find(task => approvals.has(task.id) || task.status === "waiting_input")
    ?? tasks.find(task => task.status === "failed" && unread?.has(task.id))
    ?? tasks.find(task => unread?.has(task.id));
}

type Notice = { id: string; status: "approval" | "failed" | "completed" | "waiting_input"; approvalId?: string };
type NotificationSettings = Pick<EngineSettings["notifications"], "onApprovalNeeded" | "onTaskComplete">;

/** Only show fresh engine events, never a replay of the entire task history at startup. */
export function updateNotices(previous: Notice[], event: Record<string, unknown>, settings: NotificationSettings): Notice[] {
  const id = event.taskId;
  const { type, status } = event;
  if (type === "cloud.changed") return [];
  if (type === "approval.expired" || type === "approval.resolved" || type === "plan.review_resolved" || type === "plan.review_expired") {
    return previous.filter(n => !n.approvalId || n.approvalId !== event.approvalId);
  }
  if (typeof id !== "string" || !id) return previous;
  if (type !== "task.finished" && type !== "task.queued" && type !== "task.started" && type !== "task.follow_up" && type !== "approval.required") return previous;
  const remaining = previous.filter(n => n.id !== id);
  if (event.botReminderSilent === true) return remaining;
  if (type === "task.finished" && status === "completed" && event.gitOutcome && event.gitOutcome !== "executed") {
    // A planning turn ends while the separate desktop approval is still live.
    return event.gitOutcome === "approval" ? previous : remaining;
  }
  if (type === "approval.required" && settings.onApprovalNeeded && typeof event.approvalId === "string") {
    remaining.push({ id, status: "approval", approvalId: event.approvalId });
  } else if (type === "task.finished" && ((status === "waiting_input" && settings.onApprovalNeeded)
    || ((status === "completed" || status === "failed") && settings.onTaskComplete))) {
    remaining.push({ id, status });
  }
  return remaining.slice(-3);
}

export function TaskNotices({ tasks, settings, onOpen }: {
  tasks: ReadonlyMap<string, TaskSummary>; settings: NotificationSettings; onOpen: (taskId: string) => void;
}) {
  const [queue, setQueue] = useState<Notice[]>([]);
  const { onTaskComplete, onApprovalNeeded } = settings;
  const dismiss = useCallback((item: Notice) => setQueue(old => old.filter(n => n !== item)), []);
  useEffect(() => {
    setQueue([]);
    return daemonRpc.onEvent(event => {
      // Let the existing system notification handler cover background windows.
      // Still process dismissals while hidden so resolved decisions don't reappear.
      const show = document.visibilityState === "visible" && document.hasFocus();
      if (typeof event.type === "string" && /^(task\.|approval\.|plan\.review_|cloud\.changed)/.test(event.type)) {
        // A visible workflow already announces the delivery and links to the
        // result. A second success toast would cover its drawer controls.
        const deliveredInView = show && event.type === "task.finished" && event.status === "completed" &&
          Array.from(document.querySelectorAll<HTMLElement>("[data-workflow-task]")).some(panel =>
            panel.dataset.workflowTask === event.taskId && panel.getClientRects().length > 0);
        setQueue(old => updateNotices(old, event, {
          onTaskComplete: show && onTaskComplete && !deliveredInView, onApprovalNeeded: show && onApprovalNeeded
        }));
      }
    });
  }, [onTaskComplete, onApprovalNeeded]);
  return <div className="oc-task-notices" aria-live="polite" aria-relevant="additions">
    {queue.map(item => <TaskNotice key={item.id} notice={item} task={tasks.get(item.id)}
      onClose={dismiss} onOpen={onOpen} />)}
  </div>;
}

function TaskNotice({ notice, task, onOpen, onClose }: {
  notice: Notice; task?: TaskSummary; onOpen: (id: string) => void; onClose: (item: Notice) => void;
}) {
  const en = useI18n().lang === "en";
  const state = states[notice.status];
  const Icon = state[3];
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  useEffect(() => {
    if (paused) return;
    const timeout = window.setTimeout(() => onClose(notice), notice.status === "completed" ? 4600 : 7500);
    return () => window.clearTimeout(timeout);
  }, [paused, notice, onClose]);
  if (!task) return null;
  return <div className="oc-task-notice" onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}
    onFocus={() => setFocused(true)} onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused(false); }}>
    <button type="button" className="oc-notice-open" onClick={() => { onClose(notice); onOpen(notice.id); }}>
      <span className="oc-status" data-tone={state[2]}><Icon size={17} aria-hidden />{state[en ? 1 : 0]}</span>
      <span className="oc-notice-action">{state[en ? 5 : 4]}</span>
      <span className="col-span-2 truncate text-xs text-fg-muted">{displayTaskTitle(task)}</span>
    </button>
    <button type="button" className="oc-button oc-button--icon" aria-label={en ? "Dismiss" : "关闭提示"} onClick={() => onClose(notice)}><X size={14} /></button>
  </div>;
}
