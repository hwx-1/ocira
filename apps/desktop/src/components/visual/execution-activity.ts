import { useEffect, useRef, useState } from "react";
import { isSystemNodeId, type ChatMessageView, type TaskDetail, type TaskSummary } from "../../lib/workspace-types";
import { activeWorkflow } from "../../lib/workflow-state";
import { nodeRoundOf } from "./agent-visual-model";

export type ActivityTask = {
  id: string;
  status: NonNullable<ChatMessageView["task"]>["status"];
  round?: number;
  workflowHold?: { kind: "paused" } | { kind: "failure"; nodeId: string };
  generatedWorkflow?: boolean;
};

/** A collapsed Bot card must still offer a way back to the blocked step. */
export function workflowHold(task: TaskSummary, detail?: TaskDetail): ActivityTask["workflowHold"] {
  const control = activeWorkflow(task, detail)?.control;
  if (control?.retryable.length) return { kind: "failure", nodeId: control.retryable[0] };
  if (control?.paused) return { kind: "paused" };
}

export function executionTask(task: TaskSummary, detail?: TaskDetail): TaskSummary & ActivityTask {
  if (task.status !== "running" || !detail?.editableWorkflow) return task;
  const generatedWorkflow = Object.values(detail.nodes).some(n =>
    n.planSource === "agent" && nodeRoundOf(n.nodeId) === (task.round ?? detail.editableWorkflow?.round));
  return { ...task, generatedWorkflow, workflowHold: workflowHold(task, detail) };
}

export type InspectWorkflow = (nodeId?: string, target?: "edit" | "result") => void;
export type ExecutionFocus = { nodeId: string; nonce: number; target?: "edit" } | { target: "result"; nonce: number };
type Choice = {
  scope: string;
  taskId: string;
  round: number;
  active: boolean;
  liveId?: string;
  mode: "board" | "activity" | "closed";
  minimized?: boolean;
  focus?: ExecutionFocus;
};

export const isLiveExecution = (task: ActivityTask) =>
  task.status === "running" || task.status === "queued" ||
  task.status === "waiting_input" || task.status === "waiting_approval";

/** Only the visible local conversation may supply task IDs. A fresh task list wins over replayed history. */
export function chatExecutionTasks(
  sessionId: string | null,
  messages: readonly ChatMessageView[],
  liveTasks?: ReadonlyMap<string, ActivityTask>
): ActivityTask[] {
  if (!sessionId) return [];
  const tasks: ActivityTask[] = [];
  const seen = new Set<string>();
  // History is in display order. Prefer the latest mention if a task has multiple messages.
  for (let i = messages.length - 1; i >= 0; i--) {
    const { sessionId: owner, task } = messages[i];
    if (owner !== sessionId || !task || seen.has(task.id)) continue;
    seen.add(task.id);
    if (task.status !== "unknown") tasks.push(liveTasks?.get(task.id) ?? task);
  }
  return tasks;
}

export function executionChoice(scope: string, task: ActivityTask, live: ActivityTask | undefined,
  mode: Choice["mode"], focus?: ExecutionFocus): Choice {
  return { scope, taskId: task.id, round: task.round ?? 1, active: isLiveExecution(task), liveId: live?.id, mode, focus };
}

/** A collapse applies to one turn, not to every subsequent task. Never key off event seq or timestamp. */
export function resolveExecution(scope: string | null, tasks: readonly ActivityTask[], choice: Choice | null) {
  const live = scope ? tasks.find(isLiveExecution) : undefined;
  const chosen = scope && choice?.scope === scope ? tasks.find(t => t.id === choice.taskId) : undefined;
  // Carry an already-visible panel across settlement. A historical task never
  // opens a panel just because its plan was replayed.
  const reviewing = choice?.mode !== "closed" && choice?.active && !live && chosen && !isLiveExecution(chosen);
  const manual = choice && chosen && choice.round === (chosen.round ?? 1) &&
    (reviewing || choice.active === isLiveExecution(chosen) && choice.liveId === live?.id) ? choice : null;
  const current = manual ? chosen : live;
  return {
    live,
    current,
    manual,
    mode: manual?.mode ?? (live ? "activity" : "closed"),
    focus: manual?.focus
  } as const;
}

export function useExecutionActivity(scope: string | null, tasks: readonly ActivityTask[]) {
  const [choice, setChoice] = useState<Choice | null>(null);
  const nonce = useRef(0);
  const { current, live, manual, mode, focus } = resolveExecution(scope, tasks, choice);
  // Remember the visible generated mini so success can expose its preview.
  // Direct answers, dismissed cards and old turns must not reopen themselves.
  useEffect(() => {
    if (manual) return;
    const retain = scope && live?.generatedWorkflow ? executionChoice(scope, live, live, "activity") : null;
    if (choice || retain) setChoice(previous => previous === choice ? retain : previous);
  }, [scope, choice, manual, live]);
  const close = () => {
    if (scope && current) setChoice(executionChoice(scope, current, live, "closed"));
  };
  const inspect = (taskId: string, nodeId?: string, target?: "edit" | "result") => {
    const task = tasks.find(item => item.id === taskId);
    if (scope && task) setChoice(executionChoice(scope, task, live, "board",
      target === "result" ? { target, nonce: ++nonce.current } :
        nodeId ? { nodeId, target, nonce: ++nonce.current } : undefined));
  };
  const minimize = () => {
    if (scope && current) setChoice({ ...executionChoice(scope, current, live, "activity"), minimized: true });
  };
  const toggle = (id: string) => mode === "board" && id === current?.id ? close() : inspect(id);
  return { current, mode, focus, close, inspect, minimize, toggle, minimized: manual?.minimized };
}

export type ActivityRow = {
  id: string;
  title: string;
  status: "pending" | "open" | "claimed" | "running" | "waiting_approval" | "completed" | "failed" | "cancelled";
};

const rowOrder: Record<ActivityRow["status"], number> = {
  waiting_approval: 0, running: 1, claimed: 2, failed: 3, open: 4, pending: 4, completed: 5, cancelled: 6
};

/** Count either delegated work or DAG steps (never both); old turns and internal nodes are not new work. */
export function activityRows(task: Pick<TaskSummary, "round">, detail?: TaskDetail) {
  const workers = detail?.swarm?.tasks ?? [];
  const nodes = Object.values(detail?.nodes ?? {}).filter(node => !isSystemNodeId(node.nodeId));
  const round = Math.max(task.round ?? 1,
    workers.reduce((max, item) => Math.max(max, item.round ?? 1), 1),
    nodes.reduce((max, node) => Math.max(max, nodeRoundOf(node.nodeId)), 1));
  const delegated = workers.filter(item => (item.round ?? 1) === round);
  const rows: ActivityRow[] = delegated.length
    ? delegated.map(({ id, title, status }) => ({ id, title, status }))
    : nodes.filter(node => nodeRoundOf(node.nodeId) === round)
      .map(({ nodeId: id, title, status }) => ({ id, title, status }));
  const done = rows.filter(item => item.status === "completed").length;
  return { done, total: rows.length, rows: rows.sort((a, b) => rowOrder[a.status] - rowOrder[b.status]).slice(0, 3) };
}
