import type { DelegatedTaskSteerResult } from "@myagent/protocol-sdk";
import type { SteerReceipt } from "./contracts.js";
import { SwarmState, canStopTask } from "./state.js";

export function canSteerTask(state: SwarmState, boardTaskId: string): boolean {
  const task = state.tasks.get(boardTaskId);
  return (state.options.allowSteering?.() ?? true) && canStopTask(state, boardTaskId) && task?.status === "running" && state.steeringEnabled.has(boardTaskId) && !state.steeringClosed.has(boardTaskId);
}

export function setSteerSupported(state: SwarmState, boardTaskId: string, supported: boolean): void {
  if (supported) state.steeringEnabled.add(boardTaskId);
  else {
    if (state.steeringEnabled.has(boardTaskId)) closeSteering(state, boardTaskId);
    state.steeringEnabled.delete(boardTaskId);
  }
}

export function steerTask(state: SwarmState, boardTaskId: string, requestId: string, value: string): DelegatedTaskSteerResult {
  const entries = state.steering.get(boardTaskId) ?? new Map<string, SteerReceipt>();
  if (entries.has(requestId)) return { status: "duplicate" };
  const text = value.trim();
  if (!canSteerTask(state, boardTaskId) || !text || text.length > 600) return { status: "not_active" };
  // Bound both live model input and the completed IDs retained for idempotency.
  if (entries.size >= 8 || [...entries.values()].filter(item => item.state === "queued" || item.state === "selected").length >= 3) {
    return { status: "queue_full" };
  }
  state.steering.set(boardTaskId, entries);
  entries.set(requestId, { requestId, text, state: "queued" });
  steerEvent(state, boardTaskId, requestId, "queued");
  return { status: "queued" };
}

export function steerEvent(state: SwarmState, boardTaskId: string, requestId: string, status: "queued" | "delivered" | "dropped"): void {
  state.options.broadcast({ type: "ephemeral.task_steer_" + status, taskId: state.options.taskId, boardTaskId, requestId });
}

export function hasSteerInput(state: SwarmState, boardTaskId: string): boolean {
  return canSteerTask(state, boardTaskId) && [...(state.steering.get(boardTaskId)?.values() ?? [])].some(item => item.state === "queued");
}

export function takeSteerInput(state: SwarmState, boardTaskId: string): Array<{ requestId: string; text: string }> {
  if (!canSteerTask(state, boardTaskId)) return [];
  return [...(state.steering.get(boardTaskId)?.values() ?? [])].flatMap(item => {
    if (item.state !== "queued" || !item.text) return [];
    const text = item.text;
    item.state = "selected";
    delete item.text;
    return [{ requestId: item.requestId, text }];
  });
}

export function markSteerDelivered(state: SwarmState, boardTaskId: string, requestIds: readonly string[]): void {
  if (!canStopTask(state, boardTaskId)) return;
  const entries = state.steering.get(boardTaskId);
  for (const id of requestIds) {
    const item = entries?.get(id);
    if (!item || item.state !== "selected") continue;
    item.state = "delivered";
    steerEvent(state, boardTaskId, id, "delivered");
  }
}

export function closeSteering(state: SwarmState, boardTaskId: string): void {
  state.steeringClosed.add(boardTaskId);
  state.steeringEnabled.delete(boardTaskId);
  for (const item of state.steering.get(boardTaskId)?.values() ?? []) {
    if (item.state !== "queued" && item.state !== "selected") continue;
    item.state = "dropped";
    delete item.text;
    steerEvent(state, boardTaskId, item.requestId, "dropped");
  }
}
