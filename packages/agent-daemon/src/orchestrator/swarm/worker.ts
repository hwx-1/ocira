import { requireScopedDelivery, scopeTools } from "../../sandbox/write-scope.js";
import { createHash } from "node:crypto";
import { formatDependencyHandoffs } from "../dependency-handoff.js";
import { type EphemeralAgentRecord, type BoardTaskRecord, TERMINAL_TASK_STATES } from "./contracts.js";
import { SwarmState, descendantsOf } from "./state.js";
import { finishTask, retireAgents } from "./lifecycle.js";
import { createToolsForAgent } from "./tools.js";

export async function executeClaimedTask(state: SwarmState, agent: EphemeralAgentRecord, task: BoardTaskRecord, controller: AbortController): Promise<void> {
  const toolJobs = new Set<Promise<unknown>>();
  let acceptingTools = true;
  // Don't begin I/O while the claim's publishing tool is still on the stack.
  await Promise.resolve();
  try {
    if (task.status !== "claimed" || controller.signal.aborted) return;
    task.status = "running";
    state.options.broadcast({
      type: "ephemeral.task_started",
      taskId: state.options.taskId,
      boardTaskId: task.id,
      agentId: agent.id,
      agentName: agent.name,
      timestamp: Date.now()
    });
    if (controller.signal.aborted) return;
    // Keep the inline excerpt bounded even for a single large dependency.
    // The full revision remains available via the index and agent.readHandoff.
    const upstreamContext = formatDependencyHandoffs(task.dependsOn.flatMap((depId) => {
      const dep = state.tasks.get(depId);
      if (dep?.status !== "completed") return [];
      return [{ id: dep.id, title: dep.title, deliverable: dep.deliverable ?? dep.output, receipts: dep.receipts }];
    }), { waterFill: true });

    const offeredTools = state.options.resolveScopedTools(agent, controller.signal);
    const baseTools = agent.systemToolCeiling
      ? Object.fromEntries(Object.entries(offeredTools).filter(([name]) => agent.systemToolCeiling?.has(name)))
      : offeredTools;
    const swarmTools = createToolsForAgent(state, {
      agentId: agent.id,
      depth: agent.depth,
      canDelegate: agent.role === "lead" && agent.depth < state.maxDepth,
      capabilityCeiling: agent.capabilities,
      systemToolCeiling: agent.systemToolCeiling,
      activeBoardTaskId: task.id,
      signal: controller.signal
    });
    const root = state.options.workspaceRoot ?? "";
    const mergedTools = task.writePaths
      ? scopeTools({ ...baseTools, ...swarmTools }, root, task.writePaths)
      : { ...scopeTools(baseTools, root, state.claims.get(task.id)), ...swarmTools };

    // An adapter that emits a late tool call must not start another side effect after stop.
    for (const [name, entry] of Object.entries(mergedTools)) {
      if (!entry.execute) continue;
      const execute = entry.execute;
      mergedTools[name] = { ...entry, execute: async (args, context) => {
        controller.signal.throwIfAborted();
        if (!acceptingTools) throw new Error("子任务已结束");
        const invocation = Promise.resolve(execute(args, context));
        toolJobs.add(invocation);
        try { return await invocation; } finally { toolJobs.delete(invocation); }
      } };
    }

    const output = await state.options.runSubagent({
      agent,
      boardTask: task,
      upstreamContext,
      handoffIndex: task.dependsOn.length ? JSON.stringify({
        version: 1,
        dependencies: task.dependsOn.map(id => {
          const dependency = state.tasks.get(id)!;
          const document = dependency.deliverable ?? dependency.output ?? "";
          return { id, title: dependency.title, length: Array.from(document).length,
            revision: createHash("sha256").update(document).digest("hex") };
        })
      }).replace(/[<>&]/g, char => "\\u" + char.charCodeAt(0).toString(16).padStart(4, "0")) : "",
      tools: mergedTools,
      abortSignal: controller.signal
    });

    acceptingTools = false;
    if (toolJobs.size) await Promise.allSettled([...toolJobs]);
    if (!controller.signal.aborted) {
      const unfinishedChild = Array.from(state.tasks.values()).find((child) =>
        child.publisherBoardTaskId === task.id && child.status !== "completed"
      );
      if (unfinishedChild) throw new Error(`子任务「${unfinishedChild.title}」尚未成功完成`);
      if (typeof output !== "string") {
        task.deliverable = output.deliverable;
        task.receipts = output.receipts;
      }
      requireScopedDelivery(task.writePaths, task.receipts);
      finishTask(state, task, "completed", typeof output === "string" ? output : output.output);
    }
  } catch (err) {
    if (!state.stopping.has(task.id) && !TERMINAL_TASK_STATES.has(task.status)) {
      const reason = err instanceof Error ? err.message : String(err);
      const ids = descendantsOf(state, agent.id);
      ids.delete(agent.id);
      retireAgents(state, ids, reason, (child) => child.publisherBoardTaskId === task.id || ids.has(child.publisherAgentId));
      finishTask(state, task, controller.signal.aborted ? "cancelled" : "failed", reason);
    }
  } finally {
    acceptingTools = false;
    // Some adapters stop streaming before their current tool promise settles.
    // Keep the write lock until all already-admitted tools are done.
    if (toolJobs.size) await Promise.allSettled([...toolJobs]);
    if (state.stopping.has(task.id)) {
      // A coordinating lead is not stopped until its own direct children have drained.
      const childJobs = [...state.tasks.values()]
        .filter(child => child.publisherBoardTaskId === task.id)
        .flatMap(child => state.boardJobs.get(child.id) ?? []);
      if (childJobs.length) await Promise.allSettled(childJobs);
      finishTask(state, task, "cancelled", "用户停止了此子任务");
    }
    state.claims.delete(task.id);
    state.agentControllers.delete(agent.id);
    if (agent.status !== "destroyed") {
      agent.status = "idle";
      agent.currentTaskId = undefined;
    }
    const active = state.activePerDepth.get(agent.depth) ?? 1;
    if (active > 1) state.activePerDepth.set(agent.depth, active - 1);
    else state.activePerDepth.delete(agent.depth);
    state.dispatch();
  }
}
