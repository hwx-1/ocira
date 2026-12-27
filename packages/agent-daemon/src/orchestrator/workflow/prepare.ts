import { preflightWriteScope } from "../../sandbox/write-scope.js";
import { DEFAULT_GENERAL_EXPERT_ID, DagExecutionPlanSchema, type DagExecutionPlan } from "@myagent/protocol-sdk";
import { normalizePlannerIds, validateDagDependencies } from "../dependency-handoff.js";
import { snapshotWorkspace } from "../workspace-evidence.js";
import { isReadOnlyTool } from "../agent/receipts.js";
import { retryStatus } from "../agent/progress.js";
import { taskToolRestrictions } from "../tool-profile.js";
import type { RuntimeDagNode, WorkflowInput, WorkflowHost } from "./contracts.js";
import { throwIfAborted } from "./failure-policy.js";
import { normalizePlanRoutes } from "./plan-routing.js";
import { loadWorkflowContext } from "./turn-context.js";

export async function prepareWorkflow(host: WorkflowHost, input: WorkflowInput, nid: (id: string) => string, onPreparing?: () => void) {
  const { taskId, userPrompt, forcedExpertId, modelSelection, abortSignal, round, beforeTools } = input;
  let { workspaceRoot, extraRoots } = input;
  throwIfAborted(abortSignal);
  let structured = false;
  const onStructuredPlan = () => {
    structured = true;
    host.hooks.broadcast({
      type: "dag.node_update", taskId, nodeId: nid("planner"), expertId: "system-orchestrator",
      title: "规划任务", status: "running", chunkKind: "status", outputChunk: "正在安排执行步骤…\n"
    });
  };
  const { intent, memoryTask, memoryRound, memoryQuery, scopedMemory, guidance: initialGuidance,
    publicHandoff, groupBotPrompt, groupHandoff } = loadWorkflowContext(host, input);
  let guidance = initialGuidance;
  // A durable Run already owns the graph and the exact host-validated boundary.
  const contract = host.hooks.getRunContract?.(taskId);
  const rawPlan = contract ? {
    goalSummary: contract.kind === "candidate" ? "生成并验证隔离候选" : "在隔离工作树复验组合结果",
    nodes: [{ id: "step_1", title: contract.kind === "candidate" ? "交付候选" : "组合验收",
      instruction: userPrompt, expertId: forcedExpertId ?? DEFAULT_GENERAL_EXPERT_ID, dependsOn: [], isVerificationStep: false }]
  } : await host.planDag(taskId, userPrompt, workspaceRoot, forcedExpertId, modelSelection, abortSignal, extraRoots, intent,
    (event) => host.hooks.broadcast({
      type: "dag.node_update", taskId, nodeId: nid("planner"), expertId: "system-orchestrator",
      title: "主控调度器", status: "running", chunkKind: "status", outputChunk: retryStatus(event),
      modelRetry: event, timestamp: Date.now()
    }), onStructuredPlan, round, [...scopedMemory, ...guidance], groupHandoff, groupBotPrompt);
  const parsedPlan = DagExecutionPlanSchema.parse(rawPlan);
  const normalizedPlan = structured ? normalizePlannerIds(parsedPlan) : parsedPlan;
  validateDagDependencies(normalizedPlan);
  const routeNotes = normalizePlanRoutes(host, normalizedPlan, userPrompt, forcedExpertId);
  const plan: DagExecutionPlan =
    round > 1
      ? {
          ...normalizedPlan,
          nodes: normalizedPlan.nodes.map((n) => ({
            ...n,
            id: nid(n.id),
            dependsOn: n.dependsOn.map((dep) => nid(dep))
          }))
        }
      : normalizedPlan;

  host.hooks.broadcast({
    type: "dag.plan_created",
    taskId,
    plan
  });

  if (structured) host.hooks.broadcast({
    type: "dag.node_update",
    taskId,
    nodeId: nid("planner"),
    chunkKind: "status",
    expertId: "system-orchestrator",
    title: round > 1 ? `主控调度器（第 ${round} 轮续跑）` : "主控调度器",
    status: "completed",
    outputChunk: `📋 [计划生成完毕] ${plan.goalSummary} (共 ${plan.nodes.length} 个协同节点)\n`
      + (routeNotes.length > 0 ? `🧭 [路由纠正] ${routeNotes.join("；")}\n` : "")
  });

  // 计划批准是执行前的硬阻断：此时尚未创建任何专家节点或系统工具。
  if (host.hooks.reviewPlan) {
    const review = await host.hooks.reviewPlan({ taskId, round, plan, abortSignal });
    throwIfAborted(abortSignal);
    if (!review.approved) {
      host.hooks.broadcast({
        type: "dag.node_update",
        taskId,
        nodeId: nid("planner"),
        expertId: "system-orchestrator",
        title: "计划已驳回",
        status: "failed",
        outputChunk: `\n⏸ [计划已驳回，未执行任何节点]${review.feedback ? `\n审阅意见：${review.feedback}` : ""}\n`
      });
      throw new Error(`计划已被驳回，未执行任务${review.feedback ? `：${review.feedback}` : ""}`);
    }
  }

  let executionContextPrefix = "";
  const nodeMap = new Map<string, RuntimeDagNode>();
  for (const n of plan.nodes) {
    // FIX: 显式兜底 dependsOn / isVerificationStep，避免 zod default() 推断出的 optional 与 RuntimeDagNode 必填冲突
    const runtimeNode: RuntimeDagNode = {
      ...n,
      clarification: intent === "clarify",
      dependsOn: n.dependsOn ?? [],
      isVerificationStep: n.isVerificationStep ?? false,
      status: "pending",
      retryCount: 0
    };
    nodeMap.set(n.id, runtimeNode);
    host.services.tasks.upsertDagNode({
      id: `${taskId}:${n.id}`,
      taskId,
      expertId: n.expertId,
      status: "pending",
      inputPayload: JSON.stringify(n)
    });
  }

  onPreparing?.();
  if (host.hooks.prepareExecution) {
    const prepared = await host.hooks.prepareExecution({ taskId, workspaceRoot, extraRoots, abortSignal });
    if (prepared?.workspaceRoot) workspaceRoot = prepared.workspaceRoot;
    if (prepared?.extraRoots) extraRoots = prepared.extraRoots;
    if (prepared?.promptPrefix) executionContextPrefix = prepared.promptPrefix;
    throwIfAborted(abortSignal);
  }
  const beforeToolsResult = await beforeTools?.(workspaceRoot);
  if (beforeToolsResult?.promptPrefix) {
    executionContextPrefix = [executionContextPrefix, beforeToolsResult.promptPrefix].filter(Boolean).join("\n\n");
  }
  throwIfAborted(abortSignal);
  // An approved plan may only now have acquired its isolated worktree.
  // Do not forward an uncommitted rule from the original checkout into it.
  for (const source of guidance) if (source.kind === "project-policy") source.assertActive?.();
  if (workspaceRoot !== input.workspaceRoot) guidance = host.hooks.getProjectGuidance?.(taskId, round, workspaceRoot) ?? [];
  const memoryContext = [...scopedMemory, ...guidance];
  const evidenceRoots = [workspaceRoot, ...extraRoots];
  const evidenceBefore = !contract && (intent === "edit" || intent === "resume_edit")
    ? await snapshotWorkspace(evidenceRoots, abortSignal) : undefined;
  const allSystemTools = host.hooks.getAllSystemTools({ primary: workspaceRoot, extra: extraRoots }, taskId, abortSignal);
  const maxConcurrent = Math.max(4, host.services.settings.get().execution.maxNodesPerTask * 2);
  const turn = { userPrompt, intent, limits: taskToolRestrictions(memoryQuery ?? userPrompt) };
  for (const node of nodeMap.values()) {
    if (node.writePaths) node.writePaths = preflightWriteScope(workspaceRoot, node.writePaths);
  }
  const hasDeclarations = [...nodeMap.values()].some((n) => n.writePaths !== undefined);
  const hasWriters = hasDeclarations || Object.keys(allSystemTools).some((name) => !isReadOnlyTool(name));
  // Snapshot the host execution identity once; late events cannot inherit a newer attempt.
  const delegationAttemptId = host.hooks.getDelegationAttempt?.(taskId, abortSignal);
  const owner = host.hooks.getCollaboratorOwner?.(taskId, abortSignal);
  const eligible = owner && !contract && !groupBotPrompt && !groupHandoff && !forcedExpertId
    && !userPrompt.includes("【用户通过 / 显式召唤的 Skill") && memoryTask && memoryTask.round === round
    && !memoryTask.archivedAt && !memoryTask.untrustedEvent
    && !memoryTask.parentTaskId && !memoryTask.workerId && !memoryTask.groupId && !memoryTask.botId && !memoryRound?.disableDocumentOutput;
  const collaborators = eligible ? host.collaborators.begin(taskId, JSON.stringify([
    owner, memoryTask.createdAt, workspaceRoot, extraRoots, forcedExpertId, modelSelection, turn.limits
  ]), round, () => !abortSignal?.aborted && host.hooks.getCollaboratorOwner?.(taskId, abortSignal) === owner) : undefined;
  return {
    taskId, round, abortSignal, workspaceRoot, extraRoots, userPrompt, forcedExpertId, modelSelection,
    nodeMap, allSystemTools, turn, executionContextPrefix, memoryContext, groupHandoff, groupBotPrompt,
    hasWriters, hasDeclarations, evidenceRoots, evidenceBefore, nid, delegationAttemptId,
    delegation: {
      collaborators, maxConcurrent, publicHandoff, guidance,
      recallRoot: memoryTask?.untrustedEvent ? undefined : memoryTask?.workspacePath
    }
  };
}

export type PreparedWorkflow = Awaited<ReturnType<typeof prepareWorkflow>>;
