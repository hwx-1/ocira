import { requireScopedDelivery } from "../../sandbox/write-scope.js";
import { DEFAULT_GENERAL_EXPERT_ID } from "@myagent/protocol-sdk";
import { ModelConnectionError } from "../../model-pool/model-retry.js";
import type { EphemeralAgentSwarm } from "../ephemeral-swarm.js";
import { assessNodeOutput, describeNodeOutputProblem } from "../output-guards.js";
import { assessVerification, type ToolLedgerEntry } from "../dependency-handoff.js";
import { buildNodeContext } from "./node-context.js";
import { executeAgentLoop } from "../agent/execution.js";
import { createStepControls } from "../step-controls.js";
import type { DagEngineHooks, RuntimeDagNode, WorkflowHost } from "./contracts.js";
import { GENERAL_ASSISTANT_EXPERT } from "./expert-prompts.js";
import { isTransientModelLinkError, throwIfAborted } from "./failure-policy.js";
import { emitNodeStatus } from "./events.js";
import { spawnAutoFixLoop } from "./repair.js";
import type { PreparedWorkflow } from "./prepare.js";
import { resolveDependency } from "./dependencies.js";
import { prepareNodeTools } from "./node-tools.js";

export async function runSingleExpertNode(host: WorkflowHost, run: PreparedWorkflow,
  swarm: EphemeralAgentSwarm, node: RuntimeDagNode, contextPrefix: string) {
  const { taskId, nodeMap, workspaceRoot, allSystemTools, modelSelection, abortSignal, round,
    groupHandoff, turn } = run;
  const expert = node.expertId === DEFAULT_GENERAL_EXPERT_ID
    ? GENERAL_ASSISTANT_EXPERT
    : (host.services.experts.getExpert(node.expertId) ?? GENERAL_ASSISTANT_EXPERT);
  node.expertId = expert.id;
  node.status = "running";
  node.toolLedger = [];
  host.hooks.onNodeProgress?.(taskId, abortSignal, nodeMap.values());
  const taskRecord = host.services.tasks.getTask(taskId);
  const bot = taskRecord?.botId ? host.services.tasks.getBot(taskRecord.botId) : undefined;
  const executorLabel = bot ? `${bot.name} (${expert.name})` : expert.name;
  emitNodeStatus(host, taskId, node, `\n▶ [启动节点 ${node.id}: ${node.title}] 执行角色: ${executorLabel}\n`);

  const catalog = prepareNodeTools(host, run, node, expert, swarm, taskRecord, bot);
  const { skillSources, contract, noDelegation, canSwarmDelegate, rootHistory, allNodeTools, toolProfile, botStepTools, tools } = catalog;
  const { contextSources, systemPrompt, promptWithContext } = buildNodeContext(host.services, {
    node, expert, contextPrefix, run, taskRecord, bot, catalog
  });

  try {
    contextSources.push(...skillSources);
    const structuredHistory = rootHistory
      ? host.hooks.getConversationMessages?.(taskId, round, promptWithContext)
      : undefined;
    const sandboxReadOnly = host.services.settings.get().sandbox?.mode === "read-only";
    const expertCanWrite = host.services.hasCapability(expert, "code") || host.services.hasCapability(expert, "terminal");
    const hasWritableTool =
      Object.keys(allSystemTools).length === 0
        ? expertCanWrite
        : Object.keys(allNodeTools).some((name) => {
            const canonical = name.replaceAll("_", ".");
            return canonical === "fs.editFile" || canonical === "fs.writeFile" || canonical === "fs.writeAsset" || canonical === "pty.execCommand";
          });
    const allowWrite = !contract && !sandboxReadOnly && !node.writePaths && !node.clarification && !turn?.limits?.noWrite && expertCanWrite && hasWritableTool;
    const scopedWriteAllowed = Array.isArray(node.writePaths) && node.writePaths.length > 0 && !sandboxReadOnly && !node.clarification && !turn?.limits?.noWrite && hasWritableTool;
    node.canWriteWorkspace = allowWrite || scopedWriteAllowed;
    const execute: NonNullable<DagEngineHooks["runAgentLoop"]> = host.hooks.runAgentLoop ?? (input => executeAgentLoop(input, host.services.models));
    const stepOptions = createStepControls({
      noDelegation, limits: turn?.limits, snapshot: botStepTools ?? toolProfile?.snapshot, steer: toolProfile?.steer
    });
    let { fullOutput, finalText, continuedBody, finishReason } = await execute({
      taskId, round, node, expert, modelSelection, workspaceRoot, signal: abortSignal, prompt: promptWithContext,
      allowWrite,
      systemPrompt, contextSources, structuredHistory, groupHandoff, tools,
      ...stepOptions,
      broadcast: host.hooks.broadcast,
      consumeSteeringMessages: host.hooks.consumeSteeringMessages,
      progress: (chunk, retry) => emitNodeStatus(host, taskId, node, chunk, retry)
    });
    throwIfAborted(abortSignal);

    // A generated summary is not proof that an implementation or verification happened.
    const assessment = assessNodeOutput(finalText, { finishReason: finishReason ?? "interrupted" });
    if (!assessment.ok) {
      node.status = "failed";
      node.output = fullOutput;
      node.error = describeNodeOutputProblem(assessment.problem ?? "empty");
      emitNodeStatus(host,
        taskId,
        node,
        `\n❌ [节点未完成 ${node.id}] ${describeNodeOutputProblem(assessment.problem ?? "empty")}；本轮不作成功处理。\n`
      );
      return;
    }

    if (!node.requestedUserInput) requireScopedDelivery(node.writePaths, node.toolLedger);
    if (node.isVerificationStep && !node.requestedUserInput) {
      // 收集直接上游节点在最后一次写入之后实际观测到的验证命令回执（不含已过时的写前检查）
      const upstreamChecks: ToolLedgerEntry[] = [];
      for (const depId of node.dependsOn) {
        const dep = resolveDependency(nodeMap, depId);
        const depLedger = dep?.toolLedger ?? [];
        let lastWriteIdx = -1;
        for (let i = depLedger.length - 1; i >= 0; i--) {
          if (/^(?:fs[_.](?:editFile|writeFile))$/u.test(depLedger[i].toolName)) {
            lastWriteIdx = i;
            break;
          }
        }
        for (const entry of depLedger.slice(lastWriteIdx + 1)) {
          if (entry.evidence === "validation-command") upstreamChecks.push(entry);
        }
      }
      let verdict = assessVerification(finalText, node.instruction, node.toolLedger ?? [], { upstreamChecks });
      // 当验证节点具备终端工具、却漏跑可识别验证命令或漏写独立标记时，在节点内自动补齐 1 次（对齐 Codex 闭环自愈）
      const canRetryVerification =
        !verdict.passed &&
        !verdict.recoverableFailure &&
        node.toolEventsObservable === true &&
        Boolean(allNodeTools["pty_execCommand"]) &&
        !turn?.limits?.noTerminal &&
        !(node.toolLedger ?? []).some((entry) => entry.workspaceWritePathDenied || entry.status === "rejected" || entry.executionBlocked);
      if (canRetryVerification) {
        const retryHint = verdict.reason === "缺少独立的验证结果标记"
          ? "验证命令回执已记录，但回复缺少独立的验证标记。请简短总结并在最后单独一行输出 [VERIFY_PASSED] 或 [VERIFY_FAILED]。"
          : "尚未观察到受识别的通过验证命令（如 pnpm typecheck、pnpm test、npx tsc --noEmit、vitest run 等；不要用 || true 或管道屏蔽退出码）。请直接调用 pty_execCommand 运行实际验证命令，并在结论末尾单独一行输出 [VERIFY_PASSED] 或 [VERIFY_FAILED]。";
        emitNodeStatus(host, taskId, node, `\n↪ [补充验证] ${verdict.reason}，正在本节点内补齐真实检查…\n`);
        const retryResult = await execute({
          taskId, round, node, expert, modelSelection, workspaceRoot, signal: abortSignal,
          prompt: `${promptWithContext}\n\n【上一次回复摘录】\n${finalText.slice(-2000)}\n\n【补充验证要求】${retryHint}`,
          allowWrite: !contract && !node.writePaths && !node.clarification && !turn?.limits?.noWrite && (host.services.hasCapability(expert, "code") || host.services.hasCapability(expert, "terminal")),
          systemPrompt, contextSources, groupHandoff, tools,
          ...stepOptions,
          broadcast: host.hooks.broadcast,
          consumeSteeringMessages: host.hooks.consumeSteeringMessages,
          progress: (chunk, retry) => emitNodeStatus(host, taskId, node, chunk, retry)
        });
        throwIfAborted(abortSignal);
        const retryAssessment = assessNodeOutput(retryResult.finalText, { finishReason: retryResult.finishReason ?? "interrupted" });
        if (retryAssessment.ok) {
          fullOutput = fullOutput ? `${fullOutput}\n\n${retryResult.fullOutput}` : retryResult.fullOutput;
          finalText = retryResult.finalText;
          continuedBody = retryResult.continuedBody;
          finishReason = retryResult.finishReason;
          verdict = assessVerification(finalText, node.instruction, node.toolLedger ?? [], { upstreamChecks });
        }
      }
      if (!verdict.passed) {
        node.status = "failed";
        node.output = fullOutput;
        node.error = verdict.reason;
        emitNodeStatus(host, taskId, node, `\n⚠️ [验证未通过] 节点 ${node.id} ${node.error}。\n`);
        // Only observed check failures, not unsupported/stale prose or absent
        // results, can trigger a fix and re-verification.
        if (verdict.recoverableFailure && ![...nodeMap.values()].some((n) => n.writePaths)) spawnAutoFixLoop(host, taskId, node, finalText, nodeMap);
        return;
      }
      node.verification = verdict.evidence;
    }

    if (canSwarmDelegate && swarm && !node.requestedUserInput) {
      const delegated = await swarm.waitTasks({ publisherAgentId: node.id, signal: abortSignal, requireClaimant: true });
      if (!delegated.completed || delegated.tasks.some((task) => task.status !== "completed")) {
        node.status = "failed";
        node.output = fullOutput;
        node.error = abortSignal?.aborted ? "任务已取消" : "仍有未成功完成的下发任务";
        emitNodeStatus(host, taskId, node, `\n⚠️ [节点未结算 ${node.id}] ${node.error}。\n`);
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
      emitNodeStatus(host, taskId, node, `\n⏹ [节点已取消 ${node.id}] 任务被用户终止\n`);
      return;
    }
    const detail = String(err);
    if (isTransientModelLinkError(detail)) {
      // 网络/上游波动不是本任务的代码问题：明确告知用户可以直接续跑，避免误以为任务坏了
      emitNodeStatus(host,
        taskId,
        node,
        `\n⚠️ [模型通道连接中断 ${node.id}] ${detail}\n💡 这是网络或上游模型服务的瞬时波动（不是代码问题），直接发送「继续」即可从当前进度续跑。\n`
      );
    } else {
      emitNodeStatus(host, taskId, node, `\n❌ [节点执行异常 ${node.id}] ${detail}\n`);
    }
  } finally {
    if (node.status === "failed" || node.requestedUserInput) {
      swarm?.closePublisher(node.id, node.requestedUserInput ? "等待用户确认，未完成的子任务已停止" : "主节点未完成，停止未完成的子任务");
    }
    host.hooks.onNodeProgress?.(taskId, abortSignal, nodeMap.values());
  }
}
