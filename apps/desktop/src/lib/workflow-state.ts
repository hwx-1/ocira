import type { WorkflowControlState, WorkflowRetry, WorkflowRevision } from "@myagent/protocol-sdk";
import type { TaskDetail, TaskSummary } from "./workspace-types";

export interface EditableWorkflow {
  round: number;
  attemptId: string;
  control?: WorkflowControlState;
}

export function activeWorkflow(task: TaskSummary, detail: TaskDetail | undefined, round?: number) {
  const identity = detail?.editableWorkflow;
  if (!identity || identity.control?.closed || detail?.finished || detail?.syncError ||
      task.status !== "running" || identity.attemptId !== detail?.activeAttemptId ||
      identity.round !== (round ?? task.round ?? identity.round)) return;
  return identity;
}

export interface WorkflowNotice {
  round: number;
  at: number;
  nodeId?: string;
  action: "pause" | "resume" | "queued" | "applied" | "missed" | "retry" | "finish" | "skip" | "unskip";
  revision?: number;
  attempt?: number;
}

function validState(value: unknown): value is WorkflowControlState {
  const state = value as WorkflowControlState | undefined;
  return !!state && Number.isSafeInteger(state.version) && state.version >= 0 &&
    typeof state.paused === "boolean" && Array.isArray(state.retryable) &&
    (state.scheduledSkips === undefined || (Array.isArray(state.scheduledSkips) &&
      state.scheduledSkips.every(id => typeof id === "string"))) &&
    state.retryable.every(id => typeof id === "string") && (state.closed == null || typeof state.closed === "boolean");
}

function validRevision(value: unknown): value is WorkflowRevision {
  const change = value as WorkflowRevision | undefined;
  return !!change && Number.isSafeInteger(change.revision) && change.revision > 0 &&
    typeof change.instruction === "string" && !!change.instruction.trim() && change.instruction.length <= 4000 &&
    ["queued", "applied", "missed"].includes(change.state);
}

/** Both replay and live events go through this reducer, never through the RPC
 * response. The caller has already cloned the detail and its node dictionary. */
export function applyWorkflowEvent(next: TaskDetail, event: Record<string, unknown>) {
  const { attemptId, round, control, type } = event;
  if (typeof attemptId !== "string" || !attemptId || attemptId !== next.activeAttemptId ||
      typeof round !== "number" || !Number.isSafeInteger(round) || round < 1 || next.finished) return;
  const active = next.editableWorkflow;
  if (type === "dag.workflow_ready") {
    if (!active && (control === undefined || validState(control))) {
      next.editableWorkflow = { attemptId, round, control };
      if (control) next.workflowRound = round;
    }
    return;
  }
  if (!active || active.attemptId !== attemptId || active.round !== round || active.control?.closed) return;
  const at = typeof event.timestamp === "number" ? event.timestamp : Date.now();
  const notice = (entry: Omit<WorkflowNotice, "round" | "at">) => {
    next.workflowLog = [...next.workflowLog ?? [], { ...entry, at, round }];
  };
  if (type === "dag.node_revised") {
    const { nodeId, change } = event;
    if (typeof nodeId !== "string" || !Object.hasOwn(next.nodes, nodeId) || !validRevision(change)) return;
    const node = next.nodes[nodeId];
    if (node.revision && (node.revision.revision > change.revision ||
        (node.revision.revision === change.revision && (node.revision.state !== "queued" || change.state === "queued")))) return;
    next.nodes[nodeId] = {
      ...node, revision: change,
      instruction: change.state === "applied" ? change.instruction : node.instruction
    };
    notice({ nodeId, action: change.state, revision: change.revision });
    return;
  }
  const previous = active.control;
  if (!previous || !validState(control) || control.version <= previous.version) return;
  const retry = event.retry as WorkflowRetry | undefined;
  if (retry) {
    const { nodeId, change, attempt } = retry;
    if (typeof nodeId !== "string" || !Object.hasOwn(next.nodes, nodeId) || !Number.isSafeInteger(attempt) ||
        attempt < 2 || (change && (!validRevision(change) || change.state !== "applied"))) return;
    const node = next.nodes[nodeId];
    if (!previous.retryable.includes(nodeId) || node.status !== "failed" ||
        (change && change.revision <= (node.revision?.revision ?? 0))) return;
    // Keep the previous operation receipts for inspection, but never append
    // stale model prose to the answer or count old calls towards the new run.
    next.nodes[nodeId] = {
      ...node, status: "pending", attempt, revision: change ?? node.revision,
      instruction: change?.instruction ?? node.instruction, failureSummary: undefined,
      previousRuns: [...node.previousRuns ?? [], {
        startedAt: node.startedAt, completedAt: node.completedAt, failureSummary: node.failureSummary,
        instruction: node.instruction, steps: node.steps?.filter(step => step.kind === "tool")
      }],
      output: "", resultText: "", thinking: "", phases: [], steps: [], skipped: false,
      startedAt: undefined, completedAt: undefined, updatedAt: at, retryCount: 0, modelRetry: undefined
    };
    notice({ action: "retry", nodeId, revision: change?.revision, attempt });
  } else if (!control.closed && previous.paused !== control.paused) {
    notice({ action: control.paused ? "pause" : "resume" });
  } else if (control.closed && previous.retryable.length) {
    notice({ action: "finish" });
  }
  if (!control.closed && control.scheduledSkips && previous.scheduledSkips) {
    for (const nodeId of control.scheduledSkips) {
      if (!previous.scheduledSkips.includes(nodeId)) notice({ action: "skip", nodeId });
    }
    for (const nodeId of previous.scheduledSkips) {
      if (!control.scheduledSkips.includes(nodeId)) notice({ action: "unskip", nodeId });
    }
  }
  next.editableWorkflow = { ...active, control };
}
