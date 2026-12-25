import type { DelegatedTaskStopResult } from "@myagent/protocol-sdk";
import { type EphemeralAgentRecord, type BoardTaskRecord, TERMINAL_TASK_STATES } from "./contracts.js";
import { SwarmState, notifyWaiters, descendantsOf } from "./state.js";
import { closeSteering } from "./steering.js";

export function finishTask(state: SwarmState, task: BoardTaskRecord, status: "completed" | "failed" | "cancelled", detail: string): void {
  if (TERMINAL_TASK_STATES.has(task.status)) return;
  closeSteering(state, task.id);
  const stopped = state.stopping.delete(task.id);
  task.status = status;
  task.completedAt = Date.now();
  const worker = task.claimedByAgentId && state.agents.get(task.claimedByAgentId);
  if (worker) {
    if (status === "completed") state.reusable.add(worker.id);
    else state.reusable.delete(worker.id);
    state.options.collaborators?.settle(worker.collaboratorId, status === "completed");
  }
  if (status === "completed") task.output = detail;
  else task.error = detail;
  state.options.broadcast({
    type: "ephemeral.task_finished",
    taskId: state.options.taskId,
    boardTaskId: task.id,
    agentId: task.claimedByAgentId ?? (stopped ? "" : task.assigneeAgentId ?? ""),
    agentName: task.claimedByName ?? (stopped ? "" : state.agents.get(task.assigneeAgentId ?? "")?.name ?? ""),
    status,
    outputSummary: task.output?.slice(-600),
    error: task.error
  });
}

export function revokeSteering(state: SwarmState): void {
  for (const task of state.tasks.values()) {
    // A selected instruction may be in a pending model request, or still
    // part of later model context. Never carry it across account changes.
    const used = [...(state.steering.get(task.id)?.values() ?? [])]
      .some(item => item.state === "selected" || item.state === "delivered");
    if (used) stopTask(state, task.id);
    else closeSteering(state, task.id);
  }
}

/** Stop the exact board claim and its own descendants, not the reusable worker or its siblings. */
export function stopTask(state: SwarmState, boardTaskId: string): DelegatedTaskStopResult {
  const task = state.tasks.get(boardTaskId);
  if (state.destroyed || !task || TERMINAL_TASK_STATES.has(task.status)) return { status: "not_active" };
  if (state.stopping.has(boardTaskId)) return { status: "already_requested" };
  requestTaskStop(state, task);
  state.dispatch();
  notifyWaiters(state);
  return { status: "requested" };
}

export function requestTaskStop(state: SwarmState, task: BoardTaskRecord): void {
  if (state.stopping.has(task.id) || TERMINAL_TASK_STATES.has(task.status)) return;
  state.stopping.add(task.id);
  closeSteering(state, task.id);
  state.options.broadcast({ type: "ephemeral.task_stop_requested", taskId: state.options.taskId, boardTaskId: task.id });
  const agent = state.agents.get(task.claimedByAgentId ?? "");
  const ownsClaim = agent?.currentTaskId === task.id;
  const controller = ownsClaim && agent ? state.agentControllers.get(agent.id) : undefined;
  for (const child of state.tasks.values()) {
    if (child.publisherBoardTaskId === task.id) requestTaskStop(state, child);
  }
  if (controller) {
    // The adapter may still be draining. Keep its slot and write claim until finally.
    controller.abort();
  } else {
    if (ownsClaim && agent && agent.status !== "destroyed") {
      agent.status = "idle";
      agent.currentTaskId = undefined;
    }
    finishTask(state, task, "cancelled", "用户停止了此子任务");
  }
}

export function retireAgents(state: SwarmState, ids: Set<string>, reason: string, cancelPublished: (task: BoardTaskRecord) => boolean): number {
  const retired: EphemeralAgentRecord[] = [];
  for (const id of ids) {
    state.closedPublishers.add(id);
    const agent = state.agents.get(id);
    if (!agent || agent.status === "destroyed") continue;
    agent.status = "destroyed";
    agent.currentTaskId = undefined;
    agent.destroyedAt = Date.now();
    retired.push(agent);
  }
  // Set terminal states before aborting I/O; late results can't claim, advance or settle these tasks again.
  for (const task of state.tasks.values()) {
    if (!state.stopping.has(task.id) && (cancelPublished(task) || (task.claimedByAgentId && ids.has(task.claimedByAgentId)))) {
      finishTask(state, task, "cancelled", reason);
    }
  }
  for (const agent of retired) {
    state.agentControllers.get(agent.id)?.abort();
    state.options.broadcast({
      type: "ephemeral.agent_destroyed",
      taskId: state.options.taskId,
      agentId: agent.id,
      name: agent.name,
      reason
    });
  }
  state.dispatch();
  notifyWaiters(state);
  return retired.length;
}

export function destroyAgent(state: SwarmState, agentId: string, reason = "主控主动销毁"): boolean {
  const agent = state.agents.get(agentId);
  if (!agent || agent.status === "destroyed") return false;
  const ids = descendantsOf(state, agentId);
  for (const id of ids) { const a = state.agents.get(id); if (a) state.options.collaborators?.forget(a.collaboratorId); }
  retireAgents(state, ids, reason, (task) => ids.has(task.publisherAgentId));
  return true;
}

/** Close an exited DAG node's subtree without disturbing parallel publishers. */
export function closePublisher(state: SwarmState, publisherAgentId: string, reason: string): void {
  const ids = descendantsOf(state, publisherAgentId);
  retireAgents(state, ids, reason, (task) => ids.has(task.publisherAgentId));
}

/** 对话/任务结束时统一销毁全部临时 Agent 与未完成子任务（幂等）。 */
export function destroyAll(state: SwarmState, reason = "任务结束自动清理"): number {
  if (state.destroyed) return 0;
  state.destroyed = true;
  state.options.parentAbortSignal?.removeEventListener("abort", state.onParentAbort);
  const destroyedCount = retireAgents(state, new Set(state.agents.keys()), reason, () => true);

  if (state.agents.size > 0) {
    state.options.broadcast({
      type: "ephemeral.swarm_destroyed",
      taskId: state.options.taskId,
      destroyedCount,
      reason
    });
  }
  return destroyedCount;
}
