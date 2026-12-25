import { scopesOverlap } from "../../sandbox/write-scope.js";
import type { CoreTool } from "ai";
import { SwarmState, notifyWaiters, findClaimant } from "./state.js";
import { finishTask } from "./lifecycle.js";
import { executeClaimedTask } from "./worker.js";

/** Parent and children can receive tool calls from the same model step. */
export function guardPublisherTools(state: SwarmState, catalog: Record<string, CoreTool>, readOnly: (name: string) => boolean): Record<string, CoreTool> {
  const result = { ...catalog };
  for (const [name, entry] of Object.entries(catalog)) {
    if (readOnly(name) || !entry.execute) continue;
    const execute = entry.execute;
    result[name] = {
      ...entry,
      execute: async (args, context) => {
        if (state.destroyed) return { error: "临时团队已结束" };
        if (Array.from(state.claims.values()).some((scope) => scope?.length !== 0)) {
          return { error: "子任务正在写入，请先用 agent.waitTasks 等待交付" };
        }
        state.publisherWrites++;
        try { return await execute(args, context); }
        finally { state.publisherWrites--; state.dispatch(); }
      }
    };
  }
  return result;
}

/** A cancelled claim is still consuming its slot until its adapter returns. */
export async function drain(state: SwarmState): Promise<void> {
  while (state.jobs.size) await Promise.allSettled([...state.jobs]);
}

export function dispatchReadyTasks(state: SwarmState): void {
  if (state.destroyed || state.dispatching) return;
  state.dispatching = true;
  try {
    // Insertion order gives FIFO at each depth, and lets predecessor failures cascade in one pass.
    for (const task of state.tasks.values()) {
      if (state.destroyed) break;
      if (state.stopping.has(task.id)) continue;
      if (task.status === "open") {
        const failedDep = task.dependsOn.map((id) => state.tasks.get(id))
          .find((dep) => dep?.status === "failed" || dep?.status === "cancelled");
        if (failedDep) {
          finishTask(state, task, "failed", `前置依赖任务「${failedDep.title}」未成功完成`);
          continue;
        }
        if (task.assigneeAgentId && state.agents.get(task.assigneeAgentId)?.status === "destroyed") {
          finishTask(state, task, "failed", `指派的临时 Agent 已销毁: ${task.assigneeAgentId}`);
          continue;
        }
        if (!task.dependsOn.every((id) => state.tasks.get(id)?.status === "completed")) continue;

        const claimant = findClaimant(state, task);
        if (!claimant) continue;
        task.status = "claimed";
        task.claimedByAgentId = claimant.id;
        task.claimedByName = claimant.name;
        claimant.status = "busy";
        claimant.currentTaskId = task.id;
        state.options.broadcast({
          type: "ephemeral.task_claimed",
          taskId: state.options.taskId,
          boardTaskId: task.id,
          agentId: claimant.id,
          agentName: claimant.name,
          timestamp: Date.now()
        });
      }
      if (task.status !== "claimed" || state.destroyed) continue;
      const agent = state.agents.get(task.claimedByAgentId!);
      if (!agent || agent.status === "destroyed" || state.agentControllers.has(agent.id)) continue;
      const active = state.activePerDepth.get(agent.depth) ?? 0;
      if (active >= state.maxConcurrentPerDepth) continue;

      // A coordinating lead only gets reads + delegation, so children never
      // wait behind the lead that is itself waiting for those children.
      const scope = task.writePaths ?? (agent.role === "lead" ||
        !agent.capabilities.some((c) => c === "code" || c === "terminal") ? [] : undefined);
      if (scope?.length !== 0) {
        const writers = [...state.claims.values()].filter((s) => s?.length !== 0);
        if (state.publisherWrites || writers.length >= Math.min(2, state.maxConcurrentPerDepth)
          || writers.some((other) => scopesOverlap(scope, other))) continue;
      }
      const controller = new AbortController();
      state.claims.set(task.id, scope);
      state.activePerDepth.set(agent.depth, active + 1);
      state.agentControllers.set(agent.id, controller);
      const job = executeClaimedTask(state, agent, task, controller);
      state.jobs.add(job);
      state.boardJobs.set(task.id, job);
      const clear = () => { state.jobs.delete(job); state.boardJobs.delete(task.id); };
      void job.then(clear, clear);
    }
  } finally {
    state.dispatching = false;
    notifyWaiters(state);
  }
}
