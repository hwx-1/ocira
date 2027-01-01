import { preflightWriteScope } from "../../sandbox/write-scope.js";
import { DEFAULT_GENERAL_EXPERT_ID, DagExecutionPlanSchema, type DagExecutionPlan } from "@myagent/protocol-sdk";
import { isValidationCommand, normalizePlannerIds, validateDagDependencies } from "../dependency-handoff.js";
import { snapshotWorkspace } from "../workspace-evidence.js";
import { isReadOnlyTool } from "../agent/receipts.js";
import { hasExplicitWorkspaceFileTarget } from "../delivery-contract.js";
import { retryStatus } from "../agent/progress.js";
import { ToolPolicy } from "../tool-policy.js";
import type { RuntimeDagNode, WorkflowInput, WorkflowHost } from "./contracts.js";
import { throwIfAborted } from "./failure-policy.js";
import { normalizePlanRoutes } from "./plan-routing.js";
import { loadWorkflowContext } from "./turn-context.js";
import { suggestionSource } from "./suggestion.js";
import { reportRequested } from "./resume.js";
import { diagnosticProbe } from "./outcome-report.js";
import { commandForStep, freshSessionCondition, operationVerification, singleTerminalCommand, standaloneNodeProbe } from "../../intent/terminal-request.js";
import { sessionVersionTarget } from "../operation-evidence.js";

export async function prepareWorkflow(host: WorkflowHost, input: WorkflowInput, nid: (id: string) => string, onPreparing?: () => void) {
  const { taskId, userPrompt, forcedExpertId, modelSelection, abortSignal, round, beforeTools } = input;
  let { workspaceRoot, extraRoots } = input;
  throwIfAborted(abortSignal);
  let structured = false;
  let fallback = false;
  const onStructuredPlan = (useDirect = false) => {
    if (useDirect) { fallback = true; return; }
    structured = true;
    host.hooks.broadcast({
      type: "dag.node_update", taskId, nodeId: nid("planner"), expertId: "system-orchestrator",
      title: "规划任务", status: "running", chunkKind: "status", outputChunk: "正在安排执行步骤…\n"
    });
  };
  const { intent, analysis, taskRecord, roundRecord, retrieval, guidance: initialGuidance,
    publicHandoff, groupBotPrompt, groupHandoff } = loadWorkflowContext(host, input);
  let guidance = initialGuidance;
  // A durable Run already owns the graph and the exact host-validated boundary.
  const contract = host.hooks.getRunContract?.(taskId);
  const ordinary = !contract && !forcedExpertId && !taskRecord?.untrustedEvent &&
    !taskRecord?.groupId && !taskRecord?.parentTaskId && !taskRecord?.workerId && !taskRecord?.botId &&
    roundRecord?.autoWorkflow;
  const resumed = ordinary && !taskRecord?.requirePlanApproval && round > 1
    ? host.hooks.getPriorWorkflow?.(taskId, round, abortSignal) : undefined;
  const rawPlan = resumed ? resumed.plan : contract ? {
    goalSummary: contract.kind === "candidate" ? "生成并验证隔离候选" : "在隔离工作树复验组合结果",
    nodes: [{ id: "step_1", title: contract.kind === "candidate" ? "交付候选" : "组合验收",
      instruction: userPrompt, expertId: forcedExpertId ?? DEFAULT_GENERAL_EXPERT_ID, dependsOn: [], isVerificationStep: false }]
  } : await host.planDag(taskId, userPrompt, workspaceRoot, forcedExpertId, modelSelection, abortSignal, extraRoots, intent,
    (event) => host.hooks.broadcast({
      type: "dag.node_update", taskId, nodeId: nid("planner"), expertId: "system-orchestrator",
      title: "主控调度器", status: "running", chunkKind: "status", outputChunk: retryStatus(event),
      modelRetry: event, timestamp: Date.now()
    }), onStructuredPlan, round, retrieval.assemble(guidance), groupHandoff, groupBotPrompt);
  const parsedPlan = DagExecutionPlanSchema.parse(rawPlan);
  const normalizedPlan = structured ? normalizePlannerIds(parsedPlan) : parsedPlan;
  validateDagDependencies(normalizedPlan);
  const policy = ToolPolicy.fromConstraints(analysis.constraints, roundRecord?.groupStepKind === "analysis");
  if (round > 1 && taskRecord?.groupId && (roundRecord?.groupStepKind || roundRecord?.turnIntent === "resume_edit")) {
    policy.restrict([taskRecord.prompt]);
  }
  if (resumed) policy.restrict([resumed.originalRequest]);
  const terminalAllowed = policy.permits("pty_execCommand") && !roundRecord?.groupRequestId;
  // Bind explicit command steps before route normalization and plan approval.
  // A planner may omit the evidence flag or mistakenly declare a file-only step.
  const requested = new Map<string, string>();
  if (ordinary && terminalAllowed && !resumed?.reportOnly) {
    const original = resumed?.originalRequest ?? roundRecord.rawPrompt ?? userPrompt;
    for (const node of normalizedPlan.nodes) {
      if (node.writePaths?.length || resumed && (node.writePaths !== undefined || resumed.uncertain.includes(node.id))) continue;
      const singleVerifier = !resumed && normalizedPlan.nodes.length === 1 && node.isVerificationStep;
      const exact = singleVerifier && singleTerminalCommand(original);
      if (exact && isValidationCommand(exact)) {
        // Bind the invocation even if the planner mislabeled the only
        // verification step. Another suite cannot satisfy this request.
        node.verificationKind = "code";
        requested.set(nid(node.id), exact);
        continue;
      }
      const command = singleVerifier && !structured ? exact : commandForStep(original, node.title, node.instruction);
      if (!command || node.verificationKind === "code" || isValidationCommand(command) ||
          !operationVerification(node.title + "\n" + node.instruction, "operation")) continue;
      node.isVerificationStep = true;
      node.verificationKind = "operation";
      requested.set(nid(node.id), command);
    }
  }
  // A previously approved scope may be narrowed but never re-inferred or widened.
  const routeNotes = normalizePlanRoutes(host, normalizedPlan, roundRecord?.rawPrompt ?? userPrompt, {
    terminalAllowed, writeAllowed: !policy.limits.noWrite, forcedExpertId, resumed
  });
  const environmentSetup = terminalAllowed && roundRecord?.groupStepKind === "verify" &&
    taskRecord?.groupId && normalizedPlan.nodes.length === 1 && !resumed && !contract
    ? roundRecord.groupEnvironment : undefined;
  if (environmentSetup) {
    const setup = normalizedPlan.nodes[0]!;
    setup.isVerificationStep = true;
    setup.verificationKind = "operation";
    // [] denies terminal access and advertises a read-only scheduler slot.
    // Keep an exclusive slot and enforce the setup's tool boundary in node-tools.
    delete setup.writePaths;
  }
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

  const diagnostic = ordinary && !resumed && intent === "default" &&
    diagnosticProbe(roundRecord.rawPrompt ?? userPrompt, plan.nodes, requested);
  if (diagnostic) for (const report of diagnostic.reports) {
    // An analysis of a probe is not a second operation. Establish the
    // read-only boundary before plan review and before acquiring tools.
    report.isVerificationStep = false;
    delete report.verificationKind;
    report.writePaths = [];
  }
  host.hooks.broadcast({
    type: "dag.plan_created",
    taskId,
    source: fallback ? "fallback" : structured || resumed ? "agent" : "direct",
    timestamp: Date.now(),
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
    outputChunk: fallback ? "计划格式无效，已改为单个 Agent 直接执行，按实际工具调用展示进度。\n"
      : `📋 [计划生成完毕] ${plan.goalSummary} (共 ${plan.nodes.length} 个协同节点)\n`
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

  let executionContextPrefix = resumed?.context ?? "";
  const nodeMap = new Map<string, RuntimeDagNode>();
  const original = resumed?.originalRequest ?? roundRecord?.rawPrompt ?? userPrompt;
  const standalone = ordinary && plan.nodes.length === 1 && standaloneNodeProbe(original);
  const setter = ordinary && singleTerminalCommand(original);
  const condition = setter && freshSessionCondition(original);
  const nodeDefault = setter && condition && (/^nvm alias default\s/u.test(setter) ||
    /\bnode(?:\.js)?\b/iu.test(condition) && sessionVersionTarget(condition));
  const sessionSetter = setter && condition && /^\.\/[\w./-]+$/u.test(setter) && sessionVersionTarget(condition) && setter;
  const [setup, probe] = plan.nodes;
  const separateCheck = !structured && !resumed && setter && condition && sessionVersionTarget(condition) &&
    (sessionSetter || nodeDefault) && plan.nodes.length === 2 && setup && probe &&
    requested.get(setup.id) === setter && setup.instruction === "执行 " + setter &&
    probe.isVerificationStep && probe.verificationKind === "operation" && !requested.has(probe.id) &&
    probe.dependsOn.length === 1 && probe.dependsOn[0] === setup.id && probe.instruction.endsWith(condition);
  for (const n of plan.nodes) {
    // FIX: 显式兜底 dependsOn / isVerificationStep，避免 zod default() 推断出的 optional 与 RuntimeDagNode 必填冲突
    const runtimeNode: RuntimeDagNode = {
      ...n,
      ...(environmentSetup && { environmentSetup }),
      requestedCommand: requested.get(n.id),
      ...(separateCheck && n === setup && { sessionCheckId: probe.id }),
      ...(diagnostic && diagnostic.probe === n && { diagnoseAuth: true }),
      ...(diagnostic && diagnostic.reports.includes(n) && { diagnosisReportFor: diagnostic.probe.id }),
      ...(n.isVerificationStep && n.verificationKind === "operation" && !requested.has(n.id) &&
        (standalone || nodeDefault && /\bnode\b/iu.test(n.instruction)) &&
        { nodeProbe: standalone ? original : n.instruction }),
      ...(sessionSetter && n.isVerificationStep && n.verificationKind === "operation" && !requested.has(n.id) &&
        sessionVersionTarget(n.instruction) && { sessionSetter }),
      ...(resumed?.uncertain.some(id => nid(id) === n.id) && { inspectOnly: true }),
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
  let contextOnly = resumed?.reportOnly || reportRequested(roundRecord?.rawPrompt ?? "");
  if (host.hooks.prepareExecution) {
    const prepared = await host.hooks.prepareExecution({ taskId, workspaceRoot, extraRoots, abortSignal });
    contextOnly ||= !!prepared?.contextOnly;
    if (prepared?.workspaceRoot) workspaceRoot = prepared.workspaceRoot;
    if (prepared?.extraRoots) extraRoots = prepared.extraRoots;
    if (prepared?.promptPrefix) executionContextPrefix = [prepared.promptPrefix, executionContextPrefix].filter(Boolean).join("\n\n");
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
  const evidenceRoots = [workspaceRoot, ...extraRoots];
  // A continuation containing just checks/read-only reports must not replay an
  // already completed writer to satisfy a new workspace-diff requirement.
  const verificationOnly = resumed && plan.nodes.every(n => n.isVerificationStep || n.writePaths?.length === 0);
  const explicitEdit = !!(analysis.deliverables.explicitWorkspaceTarget ||
    resumed && !contextOnly && !verificationOnly && hasExplicitWorkspaceFileTarget(resumed.originalRequest));
  const evidenceBefore = !contract && !contextOnly && !verificationOnly && (intent === "edit" || intent === "resume_edit" || explicitEdit)
    ? host.hooks.getRestoredDraft?.(taskId, abortSignal)?.before ?? await snapshotWorkspace(evidenceRoots, abortSignal) : undefined;
  const allSystemTools = host.hooks.getAllSystemTools({ primary: workspaceRoot, extra: extraRoots }, taskId, abortSignal);
  const maxConcurrent = Math.max(4, host.services.settings.get().execution.maxNodesPerTask * 2);
  if (contextOnly) {
    // Honor a stop choice even when the previous graph can no longer be loaded.
    Object.assign(policy.limits, { noTools: true, noTerminal: true, noWrite: true });
  }
  const turn = { userPrompt, intent, analysis, policy };
  for (const node of nodeMap.values()) {
    if (node.writePaths) node.writePaths = preflightWriteScope(workspaceRoot, node.writePaths);
  }
  const hasDeclarations = [...nodeMap.values()].some((n) => n.writePaths !== undefined);
  const hasWriters = hasDeclarations || Object.keys(allSystemTools).some((name) => !isReadOnlyTool(name));
  // Snapshot the host execution identity once; late events cannot inherit a newer attempt.
  const delegationAttemptId = host.hooks.getDelegationAttempt?.(taskId, abortSignal);
  const owner = host.hooks.getCollaboratorOwner?.(taskId, abortSignal);
  const eligible = owner && !contract && !groupBotPrompt && !groupHandoff && !forcedExpertId
    && !userPrompt.includes("【用户通过 / 显式召唤的 Skill") && taskRecord && taskRecord.round === round
    && !taskRecord.archivedAt && !taskRecord.untrustedEvent
    && !taskRecord.parentTaskId && !taskRecord.workerId && !taskRecord.groupId && !taskRecord.botId && !roundRecord?.disableDocumentOutput;
  const collaborators = eligible ? host.collaborators.begin(taskId, JSON.stringify([
    owner, taskRecord.createdAt, workspaceRoot, extraRoots, forcedExpertId, modelSelection, turn.policy.limits
  ]), round, () => !abortSignal?.aborted && host.hooks.getCollaboratorOwner?.(taskId, abortSignal) === owner) : undefined;
  const generated = !!resumed || structured && !fallback;
  return {
    taskId, round, abortSignal, workspaceRoot, extraRoots, userPrompt, forcedExpertId, modelSelection, generated, resumed,
    edits: !contract && intent !== "clarify" && !taskRecord?.requirePlanApproval
      ? host.hooks.registerWorkflow?.(taskId, abortSignal, round, nodeMap, {
          generated, suggest: suggestionSource(host.services.models, taskId, modelSelection)
        }) : undefined,
    nodeMap, allSystemTools, turn, executionContextPrefix, retrieval, roundRecord, guidance, groupHandoff, groupBotPrompt,
    coordinatedStep: Boolean(roundRecord?.groupStepKind && !roundRecord.groupRequestId),
    hasWriters, hasDeclarations, evidenceRoots, evidenceBefore, explicitEdit, nid, delegationAttemptId,
    delegation: {
      collaborators, maxConcurrent, publicHandoff, guidance,
      recallClaim: retrieval.claim
    }
  };
}

export type PreparedWorkflow = Awaited<ReturnType<typeof prepareWorkflow>>;
