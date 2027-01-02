import { requireScopedDelivery } from "../../sandbox/write-scope.js";
import { DEFAULT_GENERAL_EXPERT_ID } from "@myagent/protocol-sdk";
import { ModelConnectionError } from "../../model-pool/model-retry.js";
import type { EphemeralAgentSwarm } from "../ephemeral-swarm.js";
import { assessNodeOutput, describeNodeOutputProblem } from "../output-guards.js";
import { classifyToolReceipt, type ToolLedgerEntry } from "../dependency-handoff.js";
import { assessVerification, extractVerificationMarker } from "../verification-evidence.js";
import { nodeReporter } from "../agent/node-reporter.js";
import { randomUUID } from "node:crypto";
import { describeTerminalIssue, latestTerminals, nativeLaunchCommand, operationProblems, requestedCommandSettled, sessionVersionResult } from "../operation-evidence.js";
import { sessionProbeStep, singleTerminalCommand } from "../../intent/terminal-request.js";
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
import { confirmedAuthReport, requestLocalSetup, requestWriteSetup } from "./outcome-report.js";
import { measuredNodeVersion, observedSessionSetup, pendingNvmSetup, supplementTools, verificationSupplement, type Supplement } from "./verification-recovery.js";
import type { NativeLaunchCheck } from "./terminal-jobs.js";

/** True only when another branch in the workflow does not depend on `failedId`
 * and is still running or pending. Marking a terminal single-step or end-of-chain
 * failure as `autoSkipped` misleads the user into seeing "auto-skipped" right
 * before the entire turn fails. */
function hasIndependentActiveWork(nodeMap: ReadonlyMap<string, RuntimeDagNode>, failedId: string): boolean {
  const blocked = new Set<string>([failedId]);
  let changed = true;
  while (changed) {
    changed = false;
    for (const candidate of nodeMap.values()) {
      if (blocked.has(candidate.id)) continue;
      if (candidate.dependsOn.some((depId) => blocked.has(resolveDependency(nodeMap, depId)?.id ?? depId))) {
        blocked.add(candidate.id);
        changed = true;
      }
    }
  }
  for (const candidate of nodeMap.values()) {
    if (blocked.has(candidate.id)) continue;
    if (candidate.status === "pending" || candidate.status === "running") return true;
  }
  return false;
}

export async function runSingleExpertNode(host: WorkflowHost, run: PreparedWorkflow,
  swarm: EphemeralAgentSwarm, node: RuntimeDagNode, contextPrefix: string) {
  const { taskId, nodeMap, workspaceRoot, modelSelection, abortSignal, round,
    groupHandoff } = run;
  const control = run.edits?.control;
  function reportFailure(chunk: string) {
    if (control?.state.scheduledSkips && !control.state.closed && !abortSignal?.aborted &&
        !node.requestedUserInput && !node.recoveredBy && hasIndependentActiveWork(nodeMap, node.id)) {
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

    const diagnosed = node.diagnosisReportFor && nodeMap.get(node.diagnosisReportFor);
    if (diagnosed && diagnosed.diagnosedAuth && diagnosed.deliverable && !run.edits?.hasChanges &&
        !diagnosed.steered && !node.steered) {
      node.status = "completed";
      node.output = node.deliverable = diagnosed.deliverable;
      emitNodeStatus(host, taskId, node, "已依据检查回执汇总认证阻塞和本机处理步骤，未重复执行。\n");
      return;
    }

    const catalog = prepareNodeTools(host, run, node, expert, swarm, taskRecord, bot);
    const { canSwarmDelegate, rootHistory, controls } = catalog;
    const { contextSources, systemPrompt, promptWithContext } = buildNodeContext(host.services, {
      node, expert, contextPrefix, run, bot, catalog
    });

    // A preflight pause had no execution. The restored plan contains the
    // original request. A stale permission message is not today's tool state.
    const structuredHistory = rootHistory && !run.resumed?.recheckWrite
      ? host.hooks.getConversationMessages?.(taskId, round, promptWithContext)
      : undefined;
    node.canWriteWorkspace = controls.canWriteWorkspace;
    node.canEditFiles = controls.canWriteWorkspace && (controls.available("fs_writeFile") || controls.available("fs_editFile"));
    const target = [node.title, node.instruction].join("\n");
    // The surrounding group request can describe edits and build steps
    // assigned to other members. Evaluate only this setup's terminal proof.
    const environment = node.environmentSetup;
    const operation = node.verificationKind === "operation";
    const criteria = environment ? "核验运行环境" : node.nodeProbe ??
      (operation && !run.generated && nodeMap.size === 1 ? run.roundRecord?.rawPrompt ?? node.instruction :
        operation && !sessionProbeStep(target) ? node.instruction : target);
    const requestedCommand = node.requestedCommand ?? (node.verificationKind === "operation" && singleTerminalCommand(criteria));
    const targetCommand = environment?.command ?? (requestedCommand || undefined);
    const nativeCommand = targetCommand && nativeLaunchCommand(targetCommand);
    const launch: NativeLaunchCheck | undefined = nativeCommand ? { command: nativeCommand } : undefined;
    const canPauseForSetup = run.roundRecord?.autoWorkflow && !run.coordinatedStep &&
      !taskRecord?.groupId && !taskRecord?.botId && !taskRecord?.workerId && !taskRecord?.parentTaskId &&
      !taskRecord?.untrustedEvent && !host.hooks.getRunContract?.(taskId) && !run.turn.analysis.constraints.questionOnly &&
      !run.turn.analysis.constraints.diagnosisOnly && controls.available("user_ask");
    if (canPauseForSetup && run.explicitEdit && run.evidenceBefore && !run.turn.policy.limits.noWrite &&
        nodeMap.size === 1 && !node.isVerificationStep && !node.clarification && !node.inspectOnly &&
        !node.canWriteWorkspace && !run.hasDeclarations) {
      const access = host.hooks.fileAccess?.(taskId, abortSignal);
      if (access === "read-only" || access === "blocked") {
        throwIfAborted(abortSignal);
        requestWriteSetup(node);
        node.status = "completed";
        node.output = node.deliverable = node.askedQuestionsText;
        emitNodeStatus(host, taskId, node, "等待核对文件写入权限，尚未产生改动。\n");
        return;
      }
    }
    const execute: NonNullable<DagEngineHooks["runAgentLoop"]> = host.hooks.runAgentLoop ?? (input => executeAgentLoop(input, host.services.models));
    // All attempts share the original ceiling, including plugin hooks and verification retries.
    const runAttempt = (prompt: string, history?: typeof structuredHistory, supplement?: Supplement) => {
      const getStepTools = supplement ? supplementTools(controls.getHostTools, supplement.kind, criteria) : controls.getStepTools;
      return execute({
        taskId, round, node, expert, modelSelection, workspaceRoot, signal: abortSignal, prompt,
        beforeStep: control && (kind => control.boundary(abortSignal, kind === "tool" ? undefined : node.id)),
        advisoryReasoningEffort: run.turn.analysis?.recommendedEffort,
        get allowWrite() { return !supplement && !node.deliveryOnly && controls.cliWritable(); },
        hostCliTools: !!run.roundRecord?.desktopOwner && !taskRecord?.untrustedEvent && !taskRecord?.parentTaskId,
        systemPrompt, contextSources, structuredHistory: history, groupHandoff, tools: getStepTools(),
        checkPrerequisite: canPauseForSetup && !node.diagnoseAuth && node.verificationKind === "operation"
          ? () => requestLocalSetup(node) : undefined,
        shouldSummarizeReceipt: node.verificationKind === "operation" ? () => !node.steered && !run.edits?.hasChanges &&
          (requestedCommand ? requestedCommandSettled(node.toolLedger ?? [], requestedCommand)
            : sessionVersionResult(node.toolLedger ?? [], criteria) !== undefined) : undefined,
        getStepTools,
        onRecovery: category => { (node.recoveryActions ??= []).push(category); },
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
          workspaceWrite: controls.canWriteWorkspace
            && (run.explicitEdit || run.turn.intent === "edit" || run.turn.intent === "resume_edit")
            && !node.isVerificationStep && !node.clarification && !node.environmentSetup
            && run.roundRecord?.groupStepKind !== "analysis" && run.roundRecord?.groupStepKind !== "verify",
          documentOutput: Boolean(run.turn.analysis.deliverables.documentPlan)
            && controls.available("create_document") && !node.clarification && !node.isVerificationStep,
          verification: node.isVerificationStep
        },
        fallback: supplement ? undefined : {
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
    };
    const reconcile = async () => {
      if (node.requestedUserInput || !host.hooks.inspectTerminalJob) return;
      const count = await catalog.jobs.reconcile(node.toolLedger ?? [], launch,
        { target: targetCommand, checksOnly: node.verificationKind !== "operation" });
      if (count || launch?.ready) {
        (node.recoveryActions ??= []).push("background");
        if (count) emitNodeStatus(host, taskId, node, "已核对 " + count + " 个后台任务的最终退出状态。\n");
        if (launch?.ready) emitNodeStatus(host, taskId, node, "已核对本轮启动日志及原生应用子进程，开发服务仍在运行。\n");
      }
    };
    const availability = (run.resumed?.recheckWrite || node.deliveryOnly) && node.canEditFiles
      ? "\n\n【当前工具状态】本轮已核对文件工具可用。先读取目标内容，再通过 " +
        (controls.available("fs_editFile") ? "fs_editFile（filePath、oldText、newText）" : "fs_writeFile") +
        " 发起实际修改，由宿主按当前策略审批。历史中的权限信息和结果不能代替本轮回执。" : "";
    // Resolve for the executing attempt only. Avoid leaking argv via plan events,
    // failure summaries, instructions, or persisted task receipts.
    const { rechecks, scopedRecheck } = catalog;
    const originalChecks = rechecks?.length
      ? "\n\n【原始检查命令，仅作复核参考，仍需遵守当前权限及写入范围】\n" + JSON.stringify(rechecks) +
        (scopedRecheck ? "\n本步仅可原样重跑其中不改写文件的检查一次，保留原有只读限制。" : "") : "";
    const attemptResult = await runAttempt(promptWithContext + availability + originalChecks, structuredHistory);
    await reconcile();
    let { fullOutput, finalText, continuedBody, finishReason } = attemptResult;
    node.executionStop = attemptResult.executionStop;
    node.executionTelemetry = attemptResult.executionTelemetry;
    throwIfAborted(abortSignal);
    const deliverDiagnosis = () => {
      const diagnosis = !run.edits?.hasChanges && confirmedAuthReport(node);
      if (!diagnosis) return false;
      node.diagnosedAuth = true;
      node.status = "completed";
      node.output = node.deliverable = diagnosis;
      emitNodeStatus(host, taskId, node, "已核实认证阻塞，仅交付诊断，操作未成功。\n");
      return true;
    };
    if (deliverDiagnosis()) return;

    // An exhausted model and an ordinary final answer are judged on exactly
    // the same revision. Re-read after any supplementary verification turn.
    const verifyCurrent = async (text: string, upstreamChecks?: ToolLedgerEntry[]) => {
      const kind = node.verificationKind ?? "code";
      const checks = kind === "code" && (node.toolLedger?.some(e => e.checkKey) || upstreamChecks?.length)
        ? await host.hooks.verifyWorkspaceChecks?.(taskId, abortSignal) : undefined;
      throwIfAborted(abortSignal);
      return assessVerification(text, criteria, node.toolLedger ?? [], {
        kind, upstreamChecks, terminalAvailable: controls.available("pty_execCommand"), requestedCommand: targetCommand, checks, nativeReady: launch?.ready
      });
    };

    // A generated summary is not proof that an implementation or verification happened.
    const assessment = assessNodeOutput(finalText, { finishReason: finishReason ?? "interrupted" });
    if (!assessment.ok && node.isVerificationStep && !node.requestedUserInput &&
        node.recoveryActions?.includes("background") && !node.pendingEffects?.size &&
        (assessment.problem === "step-limit" || assessment.problem === "empty")) {
      // Finishing the owned job does not consume a model step. Report only
      // what the host can prove and still pass it through normal verification.
      const proof = await verifyCurrent("");
      if (proof.passed) {
        continuedBody = "";
        finalText = launch?.ready ? "本轮已核对启动日志及原生应用子进程，应用正在运行。"
          : "本轮后台命令已执行结束，宿主核对到退出码 0。";
        fullOutput = finalText;
        finishReason = "stop";
        assessment.ok = true;
      }
    }
    if (!assessment.ok) {
      node.status = "failed";
      node.output = fullOutput;
      node.error = describeNodeOutputProblem(assessment.problem ?? "empty");
      reportFailure(`\n❌ [节点未完成 ${node.id}] ${describeNodeOutputProblem(assessment.problem ?? "empty")}；本轮不作成功处理。\n`);
      return;
    }

    captureInterviewQuestion(node, continuedBody + finalText);
    // Some models quote the tool's retry instruction and then stop. Only a
    // confirmed shell lookup miss can leave this reservation open. Re-enter
    // the same tool, policy, sandbox and approval path with its own receipt.
    if (finishReason === "stop" && catalog.pendingShellRetry() && node.sessionCheckId) {
      await control?.boundary(abortSignal);
      throwIfAborted(abortSignal);
      const retry = catalog.pendingShellRetry();
      const terminal = controls.getHostTools().pty_execCommand;
      if (retry && terminal?.execute && pendingNvmSetup(node, nodeMap, !!run.edits?.hasChanges)) {
        const toolCallId = randomUUID();
        const args = { ...retry, reason: "非交互终端未找到 nvm，加载同一 shell 后重试原设置一次" };
        const reporter = nodeReporter({ taskId, node, expert, broadcast: host.hooks.broadcast });
        reporter.call?.("pty_execCommand", args, toolCallId);
        const result = await terminal.execute(args, { toolCallId, messages: [], abortSignal });
        reporter.result?.(toolCallId, classifyToolReceipt("pty_execCommand", retry.command, result));
        throwIfAborted(abortSignal);
      }
    }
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
        (node.executionStop?.reason === "blocked-tools" ||
          marker === "VERIFY_FAILED" && (lastTerminal.status !== "ok" || Boolean(lastTerminal.terminal.issue)))) {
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
          if (depLedger[i].workspaceWriteApplied) {
            lastWriteIdx = i;
            break;
          }
        }
        for (const entry of depLedger.slice(lastWriteIdx + 1)) {
          if (entry.evidence === "validation-command") upstreamChecks.push(entry);
        }
      }
      const assess = async (): Promise<ReturnType<typeof assessVerification>> => {
        const result = await verifyCurrent(finalText, upstreamChecks);
        if (launch && result.reason === operationProblems.pending) {
          result.reason = "后台命令尚未结束，未确认本轮原生应用已启动。请查看本轮作业的启动日志和应用子进程，避免重复启动。验收后只关闭自己启动的实例";
        }
        const edited = !!run.edits?.hasChanges;
        const version = !result.passed && measuredNodeVersion(node,
          run.resumed?.originalRequest ?? run.roundRecord?.rawPrompt ?? run.userPrompt, edited);
        if (version) {
          (node.recoveryActions ??= []).push("verification");
          continuedBody = "";
          fullOutput = finalText = "新会话中实测 Node.js 版本为 " + version + "。";
          emitNodeStatus(host, taskId, node, finalText + "\n");
          return { passed: true, evidence: "operation" };
        }
        if (!observedSessionSetup(node, nodeMap, edited)) return result;
        if (!result.passed) {
          (node.recoveryActions ??= []).push("verification");
          emitNodeStatus(host, taskId, node, "设置命令已返回退出码 0。继续在新会话中核对实际版本，不重复设置。\n");
        }
        // Do not pass a premature success or failure about the exact version
        // to the independent probe. Its own receipt still gates this workflow.
        continuedBody = "";
        fullOutput = finalText = "指定设置命令执行完毕，退出码 0。新会话的实际版本尚待独立核验。";
        return { passed: true, evidence: "operation" };
      };
      let verdict = await assess();
      const supplement = verificationSupplement(node, criteria, verdict, marker, controls.available, !!run.edits?.hasChanges, Boolean(launch?.ready));
      if (supplement) {
        (node.recoveryActions ??= []).push("verification");
        emitNodeStatus(host, taskId, node, supplement.kind === "report"
          ? "正在根据已有回执核对结论，不重复执行命令。\n" : "正在补齐本步所需的检查。\n");
        const previous = supplement.kind !== "report" ? "" :
          "\n\n【上一份结论，仅供核对】" + JSON.stringify(finalText.slice(-2000));
        const retryResult = await runAttempt(promptWithContext + previous + "\n\n【补充验证要求】" + supplement.hint +
          "末行单独写 [VERIFY_PASSED] 或 [VERIFY_FAILED]。", undefined, supplement);
        await reconcile();
        throwIfAborted(abortSignal);
        if (deliverDiagnosis()) return;
        const retryAssessment = assessNodeOutput(retryResult.finalText, { finishReason: retryResult.finishReason ?? "interrupted" });
        if (retryAssessment.ok) {
          fullOutput = fullOutput ? `${fullOutput}\n\n${retryResult.fullOutput}` : retryResult.fullOutput;
          finalText = retryResult.finalText;
          continuedBody = retryResult.continuedBody;
          finishReason = retryResult.finishReason;
          node.executionStop = retryResult.executionStop ?? node.executionStop;
          node.executionTelemetry = retryResult.executionTelemetry ?? node.executionTelemetry;
          if (canPauseForSetup && node.verificationKind === "operation") requestLocalSetup(node);
          verdict = await assess();
        }
      }
      if (!verdict.passed && !node.requestedUserInput) {
        node.status = "failed";
        node.output = fullOutput;
        node.error = verdict.reason;
        // Only observed check failures on writable graphs without explicit per-node
        // file scopes (`writePaths: []` is read-only, not a write-scope declaration)
        // can spawn an automatic repair + reverify loop — including in project mode.
        const hasScopedWriters = [...nodeMap.values()].some((n) => (n.writePaths?.length ?? 0) > 0);
        const access = host.hooks.fileAccess?.(taskId, abortSignal);
        const sandboxWritable = access !== "blocked" && access !== "read-only"
          && host.services.settings.get().sandbox?.mode !== "read-only";
        const stepPolicy = run.edits?.policyFor(node, run.turn.policy) ?? run.turn.policy;
        const spawnedFix = Boolean(
          verdict.recoverableFailure &&
          !hasScopedWriters &&
          !stepPolicy.limits.noWrite &&
          !run.turn.policy.limits.noWrite &&
          !run.coordinatedStep &&
          sandboxWritable &&
          node.verificationKind !== "operation" &&
          !node.requestedCommand &&
          spawnAutoFixLoop(host, taskId, node, finalText, nodeMap, run.edits)
        );
        if (spawnedFix) {
          emitNodeStatus(host, taskId, node, `\n⚠️ [验证未通过] 节点 ${node.id} ${node.error}，已触发自动修复闭环。\n`);
        } else {
          reportFailure(`\n⚠️ [验证未通过] 节点 ${node.id} ${node.error}。\n`);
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
        control.state.scheduledSkips
          ? (hasIndependentActiveWork(nodeMap, node.id) ? "已跳过这一步，其他可执行步骤会继续。" : "请检查连接，恢复后再继续。")
          : "请检查连接，然后在执行视图中查看重试选项。";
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
