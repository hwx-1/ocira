import { isWorkspaceWriteTool } from "../../sandbox/workspace-write-path.js";
import { requireScopedDelivery } from "../../sandbox/write-scope.js";
import { DEFAULT_GENERAL_EXPERT_ID } from "@myagent/protocol-sdk";
import { ModelConnectionError } from "../../model-pool/model-retry.js";
import type { EphemeralAgentSwarm } from "../ephemeral-swarm.js";
import { assessNodeOutput, describeNodeOutputProblem } from "../output-guards.js";
import { assessVerification, extractVerificationMarker, type ToolLedgerEntry } from "../dependency-handoff.js";
import { describeTerminalIssue, latestTerminals, operationProblems, requestedCommandSettled, sessionVersionResult } from "../operation-evidence.js";
import { singleTerminalCommand } from "../../intent/terminal-request.js";
import { buildNodeContext } from "./node-context.js";
import { executeAgentLoop } from "../agent/execution.js";
import type { DagEngineHooks, RuntimeDagNode, WorkflowHost } from "./contracts.js";
import { GENERAL_ASSISTANT_EXPERT } from "./expert-prompts.js";
import { isTransientModelLinkError, throwIfAborted } from "./failure-policy.js";
import { emitNodeStatus } from "./events.js";
import { spawnAutoFixLoop } from "./repair.js";
import type { PreparedWorkflow } from "./prepare.js";
import { resolveDependency } from "./dependencies.js";
import { captureInterviewQuestion } from "./questions.js";
import { prepareNodeTools } from "./node-tools.js";
import { requestLocalSetup } from "./outcome-report.js";

export async function runSingleExpertNode(host: WorkflowHost, run: PreparedWorkflow,
  swarm: EphemeralAgentSwarm, node: RuntimeDagNode, contextPrefix: string) {
  const { taskId, nodeMap, workspaceRoot, modelSelection, abortSignal, round,
    groupHandoff } = run;
  const control = run.edits?.control;
  function reportFailure(chunk: string) {
    if (control?.state.scheduledSkips && !control.state.closed && !abortSignal?.aborted && !node.requestedUserInput) {
      node.autoSkipped = true;
    }
    emitNodeStatus(host, taskId, node, chunk);
  }
  node.status = "running";
  node.toolLedger = [];
  try {
    throwIfAborted(abortSignal);
    const expert = node.expertId === DEFAULT_GENERAL_EXPERT_ID
      ? GENERAL_ASSISTANT_EXPERT
      : (host.services.experts.getExpert(node.expertId) ?? GENERAL_ASSISTANT_EXPERT);
    node.expertId = expert.id;
    host.hooks.onNodeProgress?.(taskId, abortSignal, nodeMap.values());
    const taskRecord = host.services.tasks.getTask(taskId);
    const bot = taskRecord?.botId ? host.services.tasks.getBot(taskRecord.botId) : undefined;
    const executorLabel = bot ? `${bot.name} (${expert.name})` : expert.name;
    emitNodeStatus(host, taskId, node, `\n▶ [启动节点 ${node.id}: ${node.title}] 执行角色: ${executorLabel}\n`);

    const catalog = prepareNodeTools(host, run, node, expert, swarm, taskRecord, bot);
    const { canSwarmDelegate, rootHistory, controls } = catalog;
    const { contextSources, systemPrompt, promptWithContext } = buildNodeContext(host.services, {
      node, expert, contextPrefix, run, bot, catalog
    });

    const structuredHistory = rootHistory
      ? host.hooks.getConversationMessages?.(taskId, round, promptWithContext)
      : undefined;
    node.canWriteWorkspace = controls.canWriteWorkspace;
    const criteria = node.verificationKind === "operation" && !run.generated && nodeMap.size === 1
      ? run.roundRecord?.rawPrompt ?? node.instruction : node.instruction;
    const requestedCommand = node.requestedCommand ?? (node.verificationKind === "operation" && singleTerminalCommand(criteria));
    const canPauseForSetup = run.roundRecord?.autoWorkflow && !run.coordinatedStep &&
      !taskRecord?.groupId && !taskRecord?.botId && !taskRecord?.workerId && !taskRecord?.parentTaskId &&
      !taskRecord?.untrustedEvent && !host.hooks.getRunContract?.(taskId) && !run.turn.analysis.constraints.questionOnly &&
      !run.turn.analysis.constraints.diagnosisOnly && controls.available("user_ask");
    const execute: NonNullable<DagEngineHooks["runAgentLoop"]> = host.hooks.runAgentLoop ?? (input => executeAgentLoop(input, host.services.models));
    // All attempts share the original ceiling, including plugin hooks and verification retries.
    const runAttempt = (prompt: string, history?: typeof structuredHistory) => execute({
      taskId, round, node, expert, modelSelection, workspaceRoot, signal: abortSignal, prompt,
      beforeStep: control && (kind => control.boundary(abortSignal, kind === "tool" ? undefined : node.id)),
      advisoryReasoningEffort: run.turn.analysis?.recommendedEffort,
      get allowWrite() { return controls.cliWritable(); },
      readOnlyGroupAnalysis: run.roundRecord?.groupStepKind === "analysis" && !!run.roundRecord.desktopOwner && !!taskRecord?.groupId,
      systemPrompt, contextSources, structuredHistory: history, groupHandoff, tools: controls.getStepTools(),
      checkPrerequisite: canPauseForSetup && node.verificationKind === "operation"
        ? () => requestLocalSetup(node) : undefined,
      shouldSummarizeReceipt: node.verificationKind === "operation" ? () => !node.steered && !run.edits?.hasChanges &&
        (requestedCommand ? requestedCommandSettled(node.toolLedger ?? [], requestedCommand)
          : sessionVersionResult(node.toolLedger ?? [], criteria) !== undefined) : undefined,
      getStepTools: controls.getStepTools,
      onSteering(updates) {
        node.steered = true;
        if (run.edits) run.turn.policy.restrict(updates);
        controls.onSteering(updates);
      },
      revision: run.edits && {
        pending: () => run.edits?.current(node)?.state === "queued",
        take() {
          const instruction = run.edits?.take(node);
          if (instruction) controls.onSteering([instruction]);
          return instruction;
        }
      },
      expectation: {
        workspaceWrite: controls.canWriteWorkspace && (run.turn.intent === "edit" || run.turn.intent === "resume_edit")
          && !node.isVerificationStep && !node.clarification,
        documentOutput: controls.available("create_document") && !node.clarification,
        verification: node.isVerificationStep
      },
      fallback: {
        userRequest: run.retrieval.query,
        capabilities: () => ({
          canUseComputer: controls.available("computer_apps"),
          canCreateDocument: controls.available("create_document"),
          canWriteWorkspace: controls.canWriteWorkspace && (controls.available("fs_writeFile") || controls.available("fs_editFile")),
          canAskUser: controls.available("user_ask")
        }),
        promoteGroup: (group) => controls.promoteGroup(group)
      },
      broadcast: host.hooks.broadcast,
      consumeSteeringMessages: host.hooks.consumeSteeringMessages,
      consumePeerReplies: host.hooks.consumePeerReplies,
      progress: (chunk, retry) => emitNodeStatus(host, taskId, node, chunk, retry)
    });
    const attemptResult = await runAttempt(promptWithContext, structuredHistory);
    let { fullOutput, finalText, continuedBody, finishReason } = attemptResult;
    node.executionStop = attemptResult.executionStop;
    node.executionTelemetry = attemptResult.executionTelemetry;
    throwIfAborted(abortSignal);

    // A generated summary is not proof that an implementation or verification happened.
    const assessment = assessNodeOutput(finalText, { finishReason: finishReason ?? "interrupted" });
    if (!assessment.ok) {
      node.status = "failed";
      node.output = fullOutput;
      node.error = describeNodeOutputProblem(assessment.problem ?? "empty");
      reportFailure(`\n❌ [节点未完成 ${node.id}] ${describeNodeOutputProblem(assessment.problem ?? "empty")}；本轮不作成功处理。\n`);
      return;
    }

    captureInterviewQuestion(node, continuedBody + finalText);
    const marker = extractVerificationMarker(finalText);
    const lastTerminal = latestTerminals(node.toolLedger).at(-1);
    if (node.inspectOnly && !node.requestedUserInput && (marker !== "VERIFY_PASSED" ||
        !node.toolLedger.some(entry => entry.evidence === "source-read" && entry.status === "ok"))) {
      node.status = "failed";
      node.error = "上轮操作结果不明，尚未核实，未重复执行";
      reportFailure(node.error + "\n");
      return;
    }
    if (canPauseForSetup && (node.verificationKind === "operation" || !node.isVerificationStep)) requestLocalSetup(node);
    if (!node.requestedUserInput) requireScopedDelivery(node.writePaths, node.toolLedger);
    if (!node.requestedUserInput && !node.isVerificationStep && lastTerminal &&
        (marker === "VERIFY_FAILED" || node.executionStop?.reason === "blocked-tools")) {
      node.status = "failed";
      node.output = fullOutput;
      node.error = describeTerminalIssue(lastTerminal) ?? operationProblems.failed;
      reportFailure(node.error + "\n");
      return;
    }
    if (node.isVerificationStep && !node.requestedUserInput) {
      // 收集直接上游节点在最后一次写入之后实际观测到的验证命令回执（不含已过时的写前检查）
      const upstreamChecks: ToolLedgerEntry[] = [];
      for (const depId of node.dependsOn) {
        const dep = resolveDependency(nodeMap, depId);
        const depLedger = dep?.toolLedger ?? [];
        let lastWriteIdx = -1;
        for (let i = depLedger.length - 1; i >= 0; i--) {
          if (isWorkspaceWriteTool(depLedger[i].toolName)) {
            lastWriteIdx = i;
            break;
          }
        }
        for (const entry of depLedger.slice(lastWriteIdx + 1)) {
          if (entry.evidence === "validation-command") upstreamChecks.push(entry);
        }
      }
      const verification = { upstreamChecks, kind: node.verificationKind ?? "code" as const, requestedCommand: node.requestedCommand };
      let verdict = assessVerification(finalText, criteria, node.toolLedger ?? [], verification);
      // A model may answer from the previous round without calling any tool.
      // Prompt once only when the host can prove no dispatch took place. Keep
      // the same gated tool instance and never replay an observed operation.
      const missingInvocation = node.verificationKind === "operation" && !!node.requestedCommand &&
        !verdict.passed && verdict.reason === operationProblems.unknown && node.toolLedger.length === 0 &&
        !node.inspectOnly && !node.steered && !run.edits?.hasChanges && !node.executionStop &&
        !node.mayHaveSideEffects && !node.pendingEffects?.size;
      const canRetryVerification =
        (missingInvocation || node.verificationKind !== "operation" && marker !== "VERIFY_FAILED") &&
        !verdict.passed &&
        !verdict.recoverableFailure &&
        node.toolEventsObservable === true &&
        controls.available("pty_execCommand") &&
        !(node.toolLedger ?? []).some((entry) => entry.workspaceWritePathDenied || entry.status === "rejected" || entry.executionBlocked);
      if (canRetryVerification) {
        const retryHint = missingInvocation
          ? "本轮还没有发起指定命令。历史记录不能证明本轮结果。请在当前权限内通过 pty_execCommand 单独核验本步指定的命令，按需请求审批，不得重做已完成的步骤或读取凭据。若无法执行，请说明原因。"
          : verdict.reason === "缺少独立的验证结果标记"
          ? "验证命令回执已记录，但回复缺少独立的验证标记。请简短总结并在最后单独一行输出 [VERIFY_PASSED] 或 [VERIFY_FAILED]。"
          : "尚未取得可核验的检查回执。用 pty_execCommand 单独执行相关测试或类型检查，如 cd 目录 && node --import tsx --test 测试文件。保留原始退出码，不追加 echo、管道或 || true。不要重复提交、推送或其他写入操作。结论末尾单独一行输出 [VERIFY_PASSED] 或 [VERIFY_FAILED]。";
        emitNodeStatus(host, taskId, node, `\n↪ [补充验证] ${verdict.reason}，正在本节点内补齐真实检查…\n`);
        const previous = missingInvocation ? "" : `\n\n【上一次回复摘录】\n${finalText.slice(-2000)}`;
        const retryResult = await runAttempt(`${promptWithContext}${previous}\n\n【补充验证要求】${retryHint}`);
        throwIfAborted(abortSignal);
        const retryAssessment = assessNodeOutput(retryResult.finalText, { finishReason: retryResult.finishReason ?? "interrupted" });
        if (retryAssessment.ok) {
          fullOutput = fullOutput ? `${fullOutput}\n\n${retryResult.fullOutput}` : retryResult.fullOutput;
          finalText = retryResult.finalText;
          continuedBody = retryResult.continuedBody;
          finishReason = retryResult.finishReason;
          node.executionStop = retryResult.executionStop ?? node.executionStop;
          node.executionTelemetry = retryResult.executionTelemetry ?? node.executionTelemetry;
          verdict = assessVerification(finalText, criteria, node.toolLedger ?? [], verification);
        }
      }
      if (!verdict.passed && !node.requestedUserInput) {
        node.status = "failed";
        node.output = fullOutput;
        node.error = verdict.reason;
        reportFailure(`\n⚠️ [验证未通过] 节点 ${node.id} ${node.error}。\n`);
        // Only observed check failures, not unsupported/stale prose or absent
        // results, can trigger a fix and re-verification.
        if (!node.autoSkipped && verdict.recoverableFailure && ![...nodeMap.values()].some((n) => n.writePaths)) {
          spawnAutoFixLoop(host, taskId, node, finalText, nodeMap, run.edits);
        }
        return;
      }
      if (verdict.passed && !node.requestedUserInput) node.verification = verdict.evidence;
    }

    if (node.requestedUserInput && !node.inputSections?.length) throw new Error("未收到本轮可回答的问题，请核对执行记录。");
    if (canSwarmDelegate && swarm && !node.requestedUserInput) {
      const delegated = await swarm.waitTasks({ publisherAgentId: node.id, signal: abortSignal, requireClaimant: true });
      if (!delegated.completed || delegated.tasks.some((task) => task.status !== "completed")) {
        node.status = "failed";
        node.output = fullOutput;
        node.error = abortSignal?.aborted ? "任务已取消" : "仍有未成功完成的下发任务";
        reportFailure(`\n⚠️ [节点未结算 ${node.id}] ${node.error}。\n`);
        return;
      }
    }
    node.status = "completed";
    node.deliverable = (continuedBody + finalText).trim();
    node.output = fullOutput;
    emitNodeStatus(host, taskId, node, `\n✅ [节点完成 ${node.id}]\n`);
  } catch (err) {
    node.status = "failed";
    node.error = String(err);
    if (err instanceof ModelConnectionError) node.connectionError = err;
    if (abortSignal?.aborted) {
      // 用户取消：不触发自动修复闭环
      reportFailure(`\n⏹ [节点已取消 ${node.id}] 任务被用户终止\n`);
      return;
    }
    const detail = String(err);
    if (isTransientModelLinkError(detail)) {
      const retryHint = !control || control.state.closed ? "请检查连接，恢复后再继续。" :
        control.state.scheduledSkips ? "已跳过这一步，其他可执行步骤会继续。" :
        "请检查连接，然后在执行视图中查看重试选项。";
      reportFailure(`\n⚠️ [模型通道连接中断 ${node.id}] ${detail}\n${retryHint}\n`);
    } else {
      reportFailure(`\n❌ [节点执行异常 ${node.id}] ${detail}\n`);
    }
  } finally {
    run.edits?.close(node);
    if (node.status === "failed" || node.requestedUserInput) {
      swarm?.closePublisher(node.id, node.requestedUserInput ? "等待用户确认，未完成的子任务已停止" : "主节点未完成，停止未完成的子任务");
    }
    host.hooks.onNodeProgress?.(taskId, abortSignal, nodeMap.values());
  }
}
