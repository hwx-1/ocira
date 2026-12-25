import type { WriteScope } from "../../sandbox/write-scope.js";
import {
  type EphemeralAgentRecord,
  type BoardTaskRecord,
  type SteerReceipt,
  type EphemeralSwarmOptions,
  TERMINAL_TASK_STATES
} from "./contracts.js";

/** Created once per task round. All child claims and cancellation tokens belong to this state. */
export class SwarmState {
  readonly authorities = new Map<string, string>();
  readonly signatures = new Map<string, string>();
  readonly reusable = new Set<string>();
  readonly agents = new Map<string, EphemeralAgentRecord>();
  readonly steering = new Map<string, Map<string, SteerReceipt>>();
  readonly steeringEnabled = new Set<string>();
  readonly steeringClosed = new Set<string>();
  readonly stopping = new Set<string>();
  readonly boardJobs = new Map<string, Promise<void>>();
  readonly agentControllers = new Map<string, AbortController>();
  readonly tasks = new Map<string, BoardTaskRecord>();
  readonly claims = new Map<string, WriteScope>();
  readonly jobs = new Set<Promise<void>>();
  publisherWrites = 0;
  readonly activePerDepth = new Map<number, number>();
  readonly closedPublishers = new Set<string>();
  dispatching = false;
  readonly waiters = new Set<() => void>();
  destroyed = false;
  readonly maxDepth: number;
  readonly maxAgents: number;
  readonly maxConcurrentPerDepth: number;

  constructor(readonly options: EphemeralSwarmOptions, readonly dispatch: () => void, readonly onParentAbort: () => void) {
    this.maxDepth = Math.max(1, options.maxDepth ?? 2);
    this.maxAgents = Math.max(1, options.maxAgents ?? 12);
    this.maxConcurrentPerDepth = Math.max(1, Math.floor(options.maxConcurrentPerDepth ?? 4));
  }
}

export function notifyWaiters(state: SwarmState): void {
  for (const wake of [...state.waiters]) wake();
}

export function assertPublisherOpen(state: SwarmState, id: string, activeBoardTaskId?: string): void {
  if (state.destroyed || state.closedPublishers.has(id)) throw new Error("当前主控或临时 Agent 池已销毁，无法继续操作");
  const agent = state.agents.get(id);
  if (agent && (agent.status !== "busy" || !agent.currentTaskId ||
      (activeBoardTaskId && agent.currentTaskId !== activeBoardTaskId) ||
      (state.stopping.has(agent.currentTaskId) || state.tasks.get(agent.currentTaskId)?.status !== "running"))) {
    throw new Error("当前子任务已结束，禁止继续操作任务板");
  }
}

export function publisherScope(state: SwarmState, id: string) {
  const round = state.options.round ?? 1;
  const prefix = "r" + round + "_";
  return round > 1 && id.startsWith(prefix) ? id.slice(prefix.length) : id;
}

export function canStopTask(state: SwarmState, boardTaskId: string): boolean {
  const task = state.tasks.get(boardTaskId);
  return !state.destroyed && !state.stopping.has(boardTaskId) && !!task && !TERMINAL_TASK_STATES.has(task.status);
}

export function findClaimant(state: SwarmState, task: BoardTaskRecord, includeBusy = false): EphemeralAgentRecord | undefined {
  return Array.from(state.agents.values()).find((agent) =>
    (agent.status === "idle" || (includeBusy && agent.status === "busy")) &&
    agent.parentAgentId === task.publisherAgentId &&
    (!task.assigneeAgentId || agent.id === task.assigneeAgentId) &&
    (!task.writePaths?.length || agent.capabilities.includes("code")) &&
    (!task.requiredRole || agent.role === task.requiredRole)
  );
}

export function descendantsOf(state: SwarmState, publisherId: string): Set<string> {
  const ids = new Set([publisherId]);
  // Parents are always created before their descendants.
  for (const agent of state.agents.values()) if (ids.has(agent.parentAgentId)) ids.add(agent.id);
  return ids;
}
