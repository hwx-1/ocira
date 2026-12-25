import type { CoreMessage } from "ai";
import { daemonConfig } from "../../config.js";
import type { ModelStream, StreamWithFallbackParams } from "../../model-pool/gateway/types.js";
import {
  TOOL_CALL_NOT_EXECUTED_RESULT,
  ToolArgSelfRepairTracker,
  appendToolArgSelfRepairInstruction,
  buildToolArgSelfRepairMessage,
  isToolCallFormatError
} from "../../model-pool/tool-arg-repair.js";
import { isIntroOnlyOutput } from "../output-guards.js";
import { StreamContinuationCapture } from "../stream-continuation.js";
import type { AgentLoopInput, AgentLoopResult } from "./contracts.js";
import { retryStatus } from "./progress.js";
import { AgentStream } from "./stream.js";

const CONTINUATION_NUDGE =
  "上一段只有开场白。请沿用已取得的工具结果，继续完成本节点任务，不要重复有副作用的操作。" +
  "完成后直接给出精炼结论（有改动/验证时简述结果，无则省略）。不要只回复打算做什么。";

export interface AgentModels {
  streamWithFallback(params: StreamWithFallbackParams): ModelStream;
}

/** Run exactly one node. Completion checks and dependent scheduling stay with the caller. */
export async function executeAgentLoop(input: AgentLoopInput, models: AgentModels): Promise<AgentLoopResult> {
  const {
    taskId, node, expert, modelSelection, workspaceRoot, signal: abortSignal, prompt,
    systemPrompt, structuredHistory, groupHandoff, tools, broadcast, progress, consumeSteeringMessages
  } = input;
  const output = new AgentStream();
  let finishReason: string | undefined;
  let finalText = "";
  let continuedBody = "";
  const messages: CoreMessage[] = structuredHistory && structuredHistory.length > 0
    ? [...structuredHistory]
    : [{ role: "user", content: prompt }];
  const route: { current?: { endpointId: string; logicalModelId: string } } = {};
  // Bound runaway tasks while allowing 4 full tool-budget segments, preserving context.
  const maxContinuations = 3;
  const maxSteps = daemonConfig.taskNodeMaxSteps;
  const maxToolBudget = Math.max(maxSteps * 4, 80);
  let ordinaryContinuations = 0;
  let introRetried = false;
  let toolContinuations = 0;
  const toolArgRepairTracker = new ToolArgSelfRepairTracker();
  let forceFinalSummary = false;

  // SDK continuations and Provider-internal steps consume the same queue only
  // after all tool results for the previous step have been recorded.
  const takeSteering = () => {
    if (node.requestedUserInput || abortSignal?.aborted) return;
    const updates = consumeSteeringMessages?.(taskId, abortSignal) ?? [];
    if (!updates.length) return;
    input.onSteering?.(updates);
    const text = updates.map(s => s.trim()).filter(Boolean).join("\n");
    if (!text) return;
    progress("\n🧭 [收到实时引导] 已将用户新指示注入当前执行上下文。\n");
    return "【用户实时纠偏指令】请在保留已完成工作的前提下立即调整后续步骤：\n" + text;
  };

  for (let attempt = 0; ; attempt++) {
    abortSignal?.throwIfAborted();
    let compacting = false;
    const capture = new StreamContinuationCapture();
    const step = output.step(input, capture);
    const stepTools = forceFinalSummary ? {} : input.getStepTools?.() ?? tools;
    const stream = models.streamWithFallback({
      traceId: taskId,
      expertId: expert.id,
      tier: expert.modelPreference.tier,
      preferredModelId: modelSelection?.preferredModelId ?? expert.modelPreference.preferredModelId,
      reasoningEffort: modelSelection?.reasoningEffort,
      logicalModelId: modelSelection?.logicalModelId ?? (modelSelection?.endpointId?.startsWith("provider:")
        ? modelSelection.endpointId
        : undefined),
      strict: attempt > 0 && route.current ? true : modelSelection?.strict,
      // Auto 不锁定首选物理通道；手动选择仍由 endpointId 严格限定。
      endpointId: attempt > 0 && route.current ? route.current.endpointId : modelSelection?.strict === false ? undefined : modelSelection?.endpointId,
      actualModelName: modelSelection?.strict === false ? undefined : modelSelection?.actualModelName,
      source: modelSelection?.source,
      ...(attempt > 0 && route.current ? { logicalModelId: route.current.logicalModelId, preferredModelId: route.current.logicalModelId, source: undefined, actualModelName: undefined } : {}),
      onRoute: (info) => { route.current = info; node.toolEventsObservable = info.toolEventsObservable === true; },
      onRetry: (event) => {
        if (compacting) return;
        step.flushBuffers();
        progress(retryStatus(event), event);
      },
      cwd: workspaceRoot,
      allowWrite: input.allowWrite,
      temperature: expert.modelPreference.temperature,
      system: systemPrompt,
      contextSources: input.contextSources,
      ...(groupHandoff ? { groupHandoff } : {}),
      messages,
      tools: stepTools,
      getStepTools: forceFinalSummary ? undefined : input.getStepTools,
      takeSteering,
      maxSteps,
      contextManagedSteps: true,
      lastInputTokens: output.lastInputTokens,
      onCompactingChange: (active) => {
        compacting = active;
        broadcast({
          type: "dag.node_update", taskId, nodeId: node.id, expertId: expert.id,
          status: "running", chunkKind: "status", contextCompacting: active, timestamp: Date.now()
        });
      },
      onContextCompacted: () => { output.lastInputTokens = undefined; },
      abortSignal
    });
    let result;
    try {
      result = await step.consume(stream);
    } catch (err) {
      // 工具调用写错是模型自己的失误（例如 content ↔ newContent、工具名拼写错）：把错误与正确的参数结构
      // 回灌给模型，让它在同一轮内自行改好，而不是让整个节点/整轮任务失败、等用户重新发消息。
      // 与第三方进程 Provider 通道（task-runner 把校验错误当工具结果回传）保持一致。
      if (isToolCallFormatError(err)) {
        const budget = toolArgRepairTracker.tryConsume(err);
        if (!budget.allowed) throw budget.failure;
        // 已完成执行的工具结果继续留在上下文里（含结果），没拿到结果的补「未执行」——
        // 不能因为一个参数写错就丢掉前面已做的工作，否则模型会重放有副作用的操作。
        messages.push(...capture.messages, ...capture.closeUnfinishedStep(TOOL_CALL_NOT_EXECUTED_RESULT));
        appendToolArgSelfRepairInstruction(messages, buildToolArgSelfRepairMessage({ error: err, tools: stepTools }));
        progress(`\n🔧 [自动纠错 ${budget.consecutive}/${budget.maxConsecutive}] 模型自己把工具调用写错了（参数或工具名），已把校验原因与正确的参数结构回灌给它，由它修正后重试。\n`);
        continue;
      }
      throw err;
    } finally {
      step.flushBuffers();
    }
    const { sawToolCall, sawFinish } = result;
    finishReason = result.finishReason;

    toolArgRepairTracker.recordSuccess();
    capture.finishStep();
    if (!sawFinish || !capture.safe) finishReason = "interrupted";
    if (capture.lastStepHadTools && finishReason === "stop") finishReason = "tool-calls";
    finalText = capture.lastText;
    abortSignal?.throwIfAborted();
    if (finishReason === "tool-calls") {
      // The SDK handles one step at a time. A matched tool result is the next input,
      // not a truncation and not a new user turn.
      if (!capture.lastStepHadTools) break;
      // user.ask has already generated a complete structured questionnaire.
      // Pause now, rather than prompting another answer (or more tools).
      if (node.requestedUserInput && node.askedQuestionsText) {
        finalText = "";
        finishReason = "stop";
        break;
      }
      continuedBody = "";
      messages.push(...capture.messages);
      const steering = takeSteering();
      if (steering) messages.push({ role: "user", content: steering });
      if (toolContinuations >= maxToolBudget - 1) {
        if (forceFinalSummary) break;
        forceFinalSummary = true;
        messages.push({
          role: "user",
          content: "本轮已接近工具步数上限。请停止调用新工具，立即基于已有结果简明总结：已完成项、验证结果（如有）以及尚未完成的下一步。"
        });
        progress("\n⏱ [步数接近上限] 正在汇总当前进展与验证结果...\n");
        continue;
      }
      toolContinuations++;
      continue;
    }
    const introOnlyStop = finishReason === "stop" && node.toolEventsObservable === true &&
      !sawToolCall && !node.requestedUserInput && Object.keys(tools).length > 0 && isIntroOnlyOutput(finalText);
    if ((finishReason === "length" || (introOnlyStop && !introRetried)) && ordinaryContinuations < maxContinuations) {
      if (introOnlyStop) introRetried = true;
      else continuedBody += finalText;
      ordinaryContinuations++;
      messages.push(...capture.messages);
      messages.push({ role: "user", content: introOnlyStop ? CONTINUATION_NUDGE :
        "输出因长度限制中断。请从中断处继续完成原任务，不要重复已完成的操作。" });
      continue;
    }
    break;
  }

  let { fullOutput } = output;
  if (node.requestedUserInput && node.askedQuestionsText && !finalText.includes(node.askedQuestionsText)) {
    finalText = node.askedQuestionsText;
    fullOutput = fullOutput ? `${fullOutput}\n\n${node.askedQuestionsText}` : node.askedQuestionsText;
    broadcast({
      type: "dag.node_update",
      taskId,
      nodeId: node.id,
      expertId: expert.id,
      title: node.title,
      status: "running",
      chunkKind: "text",
      outputChunk: node.askedQuestionsText
    });
  }
  return { fullOutput, finalText, continuedBody, finishReason };
}
