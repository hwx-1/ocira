import { EphemeralAgentSwarm } from "../ephemeral-swarm.js";
import type { WorkflowHost } from "./contracts.js";
import type { PreparedWorkflow } from "./prepare.js";
import { prepareSubagentContext } from "./subagent-context.js";
import { executeSubagent } from "./subagent.js";

export function createDelegation(host: WorkflowHost, run: PreparedWorkflow) {
  const { taskId, workspaceRoot, extraRoots, round, delegationAttemptId, abortSignal, turn } = run;
  const { collaborators, maxConcurrent, publicHandoff, guidance, recallClaim } = run.delegation;
  const context = {
    taskId, workspaceRoot, extraRoots, modelSelection: run.modelSelection,
    policy: turn.policy, publicHandoff, guidance, recallClaim
  };
  const swarm: EphemeralAgentSwarm = new EphemeralAgentSwarm({
    collaborators, round,
    workspaceRoot,
    taskId,
    broadcast: (event) => host.hooks.broadcast({
      ...event, round, ...(delegationAttemptId ? { attemptId: delegationAttemptId } : {})
    }),
    parentAbortSignal: abortSignal,
    allowSteering: () => host.hooks.delegationMaySteer?.(taskId, abortSignal) ?? false,
    maxConcurrentPerDepth: Math.min(maxConcurrent, Math.max(1, host.services.settings.get().execution.maxNodesPerTask)),
    resolveScopedTools: (agent, signal) => EphemeralAgentSwarm.filterSystemTools(
      agent.capabilities.flatMap(capability => {
        if (turn.policy.limits.noWrite && capability === "code") return ["read" as const];
        if (turn.policy.limits.noTerminal && capability === "terminal") return [];
        return [capability];
      }),
      host.hooks.getAllSystemTools({ primary: workspaceRoot, extra: extraRoots }, taskId, signal, { delegated: true })
    ),
    runSubagent: async input => {
      const prepared = prepareSubagentContext({
        directives: () => host.services.directives(),
        sandboxWritable: () => host.services.settings.get().sandbox?.mode !== "read-only" &&
          !["blocked", "read-only"].includes(host.hooks.fileAccess?.(taskId, abortSignal) ?? ""),
        groupSource: () => host.hooks.getExtraTools?.(taskId)?.["group.readSource"]
      }, context, input);
      const control = run.edits?.control;
      const executeChild = () => executeSubagent(host.services.models, swarm, prepared,
        control && (() => control.boundary(prepared.subSignal)));
      return control ? control.delegatedRun(executeChild) : executeChild();
    }
  });
  return swarm;
}
