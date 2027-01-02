import { randomUUID } from "node:crypto";
import { isWorkspaceWriteTool } from "../../sandbox/workspace-write-path.js";
import { DEFAULT_GENERAL_EXPERT_ID, type TaskCheckReceipt, type TaskInput } from "@myagent/protocol-sdk";
import { assessOutcome, describeCheckReason, isRecoverableCheckInLoop } from "../assess-outcome.js";
import type { ToolLedgerEntry } from "../dependency-handoff.js";
import { nodeFailure, ReportedNodeFailure, unresolvedNodes } from "../dag-failure.js";
import { composeFinalAnswer } from "../final-answer.js";
import { resolveTurnFollowUp } from "../turn-follow-up.js";
import type { ExecutionStopSummary, ExecutionTelemetry } from "../agent/governor.js";
import { checkAfterFileRetry, checkDelivery } from "./delivery.js";
import { markdownOutputs, nonCodeDeliverableOutputs } from "../delivery-contract.js";
import { failureReport } from "./outcome-report.js";
import { workflowSnapshot } from "./resume.js";
import type { RuntimeDagNode, WorkflowHost } from "./contracts.js";
import { throwIfAborted } from "./failure-policy.js";
import { emitFinalAnswer, emitNodeStatus } from "./events.js";
import type { PreparedWorkflow } from "./prepare.js";

function summarizeToolLedger(entries: ToolLedgerEntry[]): string {
  if (entries.length === 0) return "";
  const reads: string[] = [];
  const writes: string[] = [];
  const commands: string[] = [];
  const others: string[] = [];
  for (const entry of entries) {
    const name = entry.toolName.replaceAll("_", ".");
    const label = entry.target ? `${name}(${entry.target})` : name;
    const suffix = entry.status === "ok" ? "" : ` [${entry.status}]`;
    if (name.startsWith("fs.readFile") || name.startsWith("fs.list") || name.startsWith("fs.search") || name.startsWith("git.")) {
      reads.push(`${label}${suffix}`);
    } else if (isWorkspaceWriteTool(name)) {
      writes.push(`${label}${suffix}`);
    } else if (name === "pty.execCommand") {
      commands.push(`${label}${suffix}`);
    } else if (name !== "plan.update") {
      others.push(`${label}${suffix}`);
    }
  }
  const parts: string[] = [];
  if (reads.length > 0) parts.push(`查阅(${reads.length}): ${[...new Set(reads)].slice(0, 8).join(", ")}`);
  if (writes.length > 0) parts.push(`修改(${writes.length}): ${writes.slice(0, 12).join(", ")}`);
  if (commands.length > 0) parts.push(`命令(${commands.length}): ${commands.slice(0, 8).join("; ")}`);
  if (others.length > 0) parts.push(`其他(${others.length}): ${others.slice(0, 6).join(", ")}`);
  return parts.join("\n");
}

type Outcome =
  | { status: "completed" }
  | { status: "waiting_input"; input: TaskInput }
  | { status: "failed"; error: Error; origin?: RuntimeDagNode };

function buildCheckRecoveryNode(
  run: PreparedWorkflow,
  nodes: readonly RuntimeDagNode[],
  problems: readonly TaskCheckReceipt[]
): RuntimeDagNode {
  const issues = problems.map(describeCheckReason).join("；") || "已带入上次未通过检查的草稿，本次还没有复查记录";
  const hints: string[] = [];
  const outputs = run.roundRecord?.deliveryContract?.outputs;
  const docs = markdownOutputs(outputs);
  const nonCode = !docs && nonCodeDeliverableOutputs(outputs);
  if (docs) hints.push("本步只交付文档，必交文件为 " + JSON.stringify(outputs) +
    "。保留已核实的内容和原有分工，不得为了通过检查修改业务源码、测试或环境配置。");
  else if (nonCode) hints.push("本步只交付设计/原型/规范产物，必交文件为 " + JSON.stringify(outputs) +
    "。保留已核实的内容和原有分工，不得为了通过检查修改业务源码、测试或环境配置。");
  if (!problems.length) hints.push("保留已恢复的改动，在当前版本上运行本步要求的检查，确认实际退出结果。");
  if (problems.some(c => c.status === "pending")) {
    const jobIds = problems.map(c => c.jobId).filter(Boolean).join("、");
    hints.push(`对仍在运行的后台检查${jobIds ? `（${jobIds}）` : ""}，先调用 job.status / job.output 确认执行结束与退出码。`);
  }
  if (problems.some(c => c.status === "stale")) {
    hints.push("此前检查通过后工作区文件又有变更，请在当前最终文件版本上重新运行验证命令确认通过。");
  }
  if (problems.some(c => c.status === "failed")) {
    hints.push("定位失败原因，只修复本步授权范围内的问题并重跑对应检查。无法修复时说明证据与影响，不重复尝试同一失败。");
  }
  if (problems.some(c => c.status === "blocked")) {
    hints.push("部分检查执行受阻。对本步所需检查，排除已确认的阻碍后再复核。若确属环境限制，明确说明未验证范围。不得用缩小范围、跳过测试或过滤退出码代替原检查。");
  }
  const prior = nodes.map(node => node.deliverable?.trim() || node.output?.trim() || "").filter(Boolean).join("\n\n").slice(-6000);
  return {
    id: run.nid("check_reverify"),
    recoveryActions: ["check"],
    recheckKeys: problems.filter(check => check.status !== "pending").map(check => check.key),
    title: "闭环复核检查结果",
    expertId: run.forcedExpertId ?? nodes.at(-1)?.expertId ?? DEFAULT_GENERAL_EXPERT_ID,
    instruction: [
      `原始任务：${run.userPrompt}`,
      prior ? `本轮已完成内容摘录：\n${prior}` : "",
      `【闭环自检】宿主在提交前核对检查台账发现以下待处理项：${issues}。`,
      hints.join("\n"),
      "完成后请给出一份完整的最终回复，保留前置步骤的核心交付明细（如提交哈希、远端仓库/分支核验计数、关键变更清单或设计交付列表）并附上本次最终版本上的验证结果；不要丢弃前序已确认的交付证据，也不要虚报未通过的检查。"
    ].filter(Boolean).join("\n\n"),
    dependsOn: [],
    isVerificationStep: false,
    status: "pending",
    retryCount: 0
  };
}

/** Resolve the latest graph, including any repair, re-verification and delivery retry.
 * No final answer is visible until a single outcome has been selected. */
async function resolveOutcome(host: WorkflowHost, run: PreparedWorkflow,
  retryDelivery: (node: RuntimeDagNode) => Promise<void>): Promise<Outcome> {
  const { nodeMap, round, taskId, abortSignal } = run;
  let retried = false;
  let checkRetried = false;
  for (;;) {
    throwIfAborted(abortSignal);
    const nodes = [...nodeMap.values()];
    // An intentionally omitted step supplies no evidence. Other completed work
    // can stand on its own, but missing verification and blocked dependents cannot.
    const hasResult = nodes.some(n => n.status === "completed" && !n.requestedUserInput);
    const failed = unresolvedNodes(nodeMap).filter(n =>
      !hasResult || !n.skippedByUser || n.isVerificationStep || n.recoveryStage);
    if (failed.length) {
      const origin = failed.find(n => !n.skipped) ?? failed[0];
      const cause = origin.error ? "。原因：" + origin.error.slice(0, 500) : "";
      const names = failed.map(node => node.title).join("、");
      const connection = failed.length === 1 ? origin.connectionError : undefined;
      return { status: "failed", origin,
        error: connection ?? new Error(`本轮存在未完成节点（${failed.length} 个）：${names}${cause}`) };
    }
    const sections = nodes.flatMap(node => node.inputSections ?? []);
    if (sections.length) {
      const question = assessOutcome({ status: "waiting_input", round, input: { requestId: randomUUID(), round, sections } });
      return question.input ? { status: "waiting_input", input: question.input }
        : { status: "failed", error: new Error(question.error) };
    }
    const decision = await checkDelivery(run, nodes, retried);
    throwIfAborted(abortSignal);
    if (decision.action === "reject") return { status: "failed", error: new Error(decision.reason) };
    if (decision.action === "accept") {
      const review = retried && checkAfterFileRetry(run, nodes);
      if (review) {
        nodeMap.set(review.id, review);
        emitNodeStatus(host, taskId, review, "\n已补齐文件，正在核对原请求中的检查项。\n");
        await retryDelivery(review);
        throwIfAborted(abortSignal);
        continue;
      }
      if (
        !checkRetried &&
        host.hooks.verifyWorkspaceChecks &&
        !run.edits?.hasChanges &&
        !run.turn.policy.limits.noTerminal && !run.turn.policy.limits.noTools &&
        Boolean(run.allSystemTools["pty.execCommand"])
      ) {
        const checks = await host.hooks.verifyWorkspaceChecks(taskId, abortSignal);
        throwIfAborted(abortSignal);
        const contract = host.hooks.getRunContract?.(taskId);
        const canEditInRecovery = !run.hasDeclarations && !run.turn.policy.limits.noWrite && contract?.kind !== "integration";
        const actionable = (checks ?? []).filter(check =>
          isRecoverableCheckInLoop(check) && (check.status !== "failed" || canEditInRecovery)
        );
        const recheckDraft = !checks?.length && host.hooks.getRestoredDraft?.(taskId, abortSignal)?.needsRecheck;
        if (actionable.length > 0 || recheckDraft) {
          checkRetried = true;
          const retry = buildCheckRecoveryNode(run, nodes, actionable);
          nodeMap.set(retry.id, retry);
          const reason = recheckDraft ? "已恢复上次草稿" : actionable.map(describeCheckReason).join("；");
          emitNodeStatus(host, taskId, retry, `\n↪ [闭环自检] ${reason}，正在本轮内自动复核…\n`);
          await retryDelivery(retry);
          throwIfAborted(abortSignal);
          continue;
        }
      }
      return { status: "completed" };
    }
    const retry = decision.node;
    retry.recoveryActions = ["delivery"];
    retried = true;
    nodeMap.set(retry.id, retry);
    emitNodeStatus(host, taskId, retry, "\n↪ [继续执行] 本轮尚未产生实际改动，将在原权限范围内再尝试一次。\n");
    await retryDelivery(retry);
    throwIfAborted(abortSignal);
    if (retry.status !== "completed" && retry.status !== "failed") {
      return { status: "failed", error: new Error("尝试继续执行后仍未完成，请检查节点错误和权限") };
    }
  }
}

function aggregateTelemetry(nodes: readonly RuntimeDagNode[]): {
  executionStop?: ExecutionStopSummary;
  executionTelemetry?: ExecutionTelemetry;
} {
  let executionStop: ExecutionStopSummary | undefined;
  let hasTelemetry = false;
  const totals: ExecutionTelemetry = {
    nonMutatingSteps: 0,
    productiveDiscoverySteps: 0,
    stalledSteps: 0,
    shellStepsWithoutAction: 0,
    failedToolSteps: 0,
    rejectedToolSteps: 0,
    emptySearchSteps: 0,
    successfulWrites: 0,
    successfulDocuments: 0
  };
  for (const node of nodes) {
    if (node.executionStop) executionStop = node.executionStop;
    if (!node.executionTelemetry) continue;
    hasTelemetry = true;
    totals.nonMutatingSteps += node.executionTelemetry.nonMutatingSteps;
    totals.productiveDiscoverySteps += node.executionTelemetry.productiveDiscoverySteps;
    totals.stalledSteps += node.executionTelemetry.stalledSteps;
    totals.shellStepsWithoutAction += node.executionTelemetry.shellStepsWithoutAction;
    totals.failedToolSteps += node.executionTelemetry.failedToolSteps;
    totals.rejectedToolSteps += node.executionTelemetry.rejectedToolSteps;
    totals.emptySearchSteps += node.executionTelemetry.emptySearchSteps;
    totals.successfulWrites += node.executionTelemetry.successfulWrites;
    totals.successfulDocuments += node.executionTelemetry.successfulDocuments;
  }
  return {
    ...(executionStop ? { executionStop } : {}),
    ...(hasTelemetry ? { executionTelemetry: totals } : {})
  };
}

export async function settleWorkflow(host: WorkflowHost, run: PreparedWorkflow,
  retryDelivery: (node: RuntimeDagNode) => Promise<void>) {
  const outcome = await resolveOutcome(host, run, retryDelivery);
  const { taskId, round, abortSignal, delegationAttemptId, nid } = run;
  const nodes = [...run.nodeMap.values()];
  const answer = composeFinalAnswer(outcome.status === "waiting_input" ? nodes.filter(n => n.requestedUserInput) : nodes);
  let assistantOutput = answer.finalAnswer;
  if (outcome.status === "failed") {
    // A failed evidence check must not publish the model's unsupported success claim.
    assistantOutput = outcome.origin ? failureReport(nodes, outcome.origin) : outcome.error.message;
    delete answer.sourceNodeId;
  } else if (outcome.status === "completed" && !run.turn.policy.limits.noWrite) {
    const notice = await host.hooks.finalizeDocuments?.(taskId, assistantOutput, abortSignal);
    if (notice) assistantOutput = [assistantOutput, notice].filter(Boolean).join("\n\n");
  }
  const taskRecord = host.services.tasks.getTask(taskId);
  const interactiveTask = !run.coordinatedStep && !taskRecord?.untrustedEvent && !taskRecord?.parentTaskId;
  const workflow = interactiveTask && outcome.status !== "completed" && run.roundRecord?.autoWorkflow &&
    !taskRecord?.requirePlanApproval && !run.edits?.hasChanges && !run.resumed?.reportOnly &&
    (run.generated || nodes.some(n => n.verificationKind === "operation" || n.waitingForSetup))
    ? workflowSnapshot(nodes, run.resumed?.previousRound) : undefined;
  const followUp = interactiveTask
    ? resolveTurnFollowUp({
        status: outcome.status,
        nodes,
        sourceNodeId: answer.sourceNodeId,
        finalAnswer: assistantOutput,
        generatedWorkflow: run.generated && run.roundRecord?.autoWorkflow === true,
        resumableWorkflow: !!workflow,
        intent: run.turn.intent
      })
    : undefined;
  throwIfAborted(abortSignal);
  const { executionStop, executionTelemetry } = aggregateTelemetry(nodes);
  const actions = nodes.flatMap(n => [...(n.recoveryActions ?? []), ...(n.recoveryStage === "repair" ? ["check" as const] : [])]);
  const setup = nodes.find(n => n.waitingForSetup)?.setupIssue ?? (nodes.some(n => n.diagnosedAuth) ? "authorization" : undefined);
  host.hooks.onTurnCompleted?.({
    taskId, signal: abortSignal, round, status: outcome.status, assistantOutput, followUp, sourceNodeId: answer.sourceNodeId,
    ...(actions.length || setup ? { interventions: { actions, ...(setup && { issue: setup }) } } : {}),
    ...(outcome.status === "failed" && interactiveTask && { failureReport: assistantOutput }),
    ...(workflow && { workflow }),
    input: outcome.status === "waiting_input" ? outcome.input : undefined,
    toolSummary: summarizeToolLedger(nodes.flatMap(n => [...n.previousLedger ?? [], ...n.toolLedger ?? []])),
    ...(executionStop ? { executionStop } : {}),
    ...(executionTelemetry ? { executionTelemetry } : {})
  });
  if (outcome.status !== "failed") {
    host.hooks.broadcast({
      type: "dag.node_update", taskId, nodeId: nid("summary"), expertId: "system-orchestrator",
      title: "编排汇总", status: "completed",
      outputChunk: outcome.status === "waiting_input" ? "\n等待用户回答。\n" :
        host.hooks.deferFinalAnswer ? "\n正在核对交付结果。\n" : "\n🏁 [任务执行完毕]\n"
    });
  } else if (outcome.origin && !outcome.origin.connectionError) {
    host.hooks.broadcast({
      type: "dag.node_update", taskId, nodeId: nid("orchestrator-failed"),
      expertId: "system-orchestrator", title: "本轮未完成", status: "failed", failure: nodeFailure(outcome.origin),
      outputChunk: "\n❌ [本轮未完成] " + outcome.origin.title + "\n"
    });
  }
  if (!host.hooks.deferFinalAnswer) {
    emitFinalAnswer(host, taskId, round, outcome.status, assistantOutput, answer.sourceNodeId, delegationAttemptId, followUp);
  }
  if (outcome.status === "failed") {
    if (outcome.origin && !outcome.origin.connectionError) {
      throw new ReportedNodeFailure(outcome.error.message, nodeFailure(outcome.origin));
    }
    throw outcome.error;
  }
  if (outcome.status === "waiting_input") return outcome.status;
}
