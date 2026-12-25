import type { CoreMessage } from "ai";
import { daemonConfig } from "../../config.js";
import { keepDelegatedFollowUp } from "../../context/compaction.js";
import { ThinkStreamSplitter } from "../../model-pool/think-stream.js";
import {
  TOOL_CALL_NOT_EXECUTED_RESULT,
  ToolArgSelfRepairTracker,
  appendToolArgSelfRepairInstruction,
  buildToolArgSelfRepairMessage,
  isToolCallFormatError
} from "../../model-pool/tool-arg-repair.js";
import type { EphemeralAgentSwarm } from "../ephemeral-swarm.js";
import { assessNodeOutput } from "../output-guards.js";
import { toolTargetFromArgs, type ToolLedgerEntry } from "../dependency-handoff.js";
import { StreamContinuationCapture } from "../stream-continuation.js";
import { captureObservedReceipt } from "../agent/receipts.js";
import { retryStatus } from "../agent/progress.js";
import { taskToolRestrictions } from "../tool-profile.js";
import type { AgentModels } from "../agent/execution.js";
import type { SubagentContext } from "./subagent-context.js";

export async function executeSubagent(models: AgentModels, swarm: EphemeralAgentSwarm, context: SubagentContext) {
  const { taskId, workspaceRoot, limits, modelSelection, agent, boardTask, subSignal, childToolProfile,
    subSystem, subPrompt, subHandoff, contextSources } = context;
  const messages: CoreMessage[] = [{ role: "user", content: subPrompt }];
  let fullOutput = "";
  let continuedDeliverable = "";
  const ledger: ToolLedgerEntry[] = [];
  const validationJobs = new Map<string, string>();
  let lastInputTokens: number | undefined;
  let route: { endpointId: string; logicalModelId: string } | undefined;
  let ordinaryContinuations = 0;
  const maxToolSegments = daemonConfig.taskNodeMaxSteps * 4;
  const toolArgRepairTracker = new ToolArgSelfRepairTracker();
  let noWrite = limits.noWrite;
  let noTerminal = limits.noTerminal;
  let pendingSteerReceipts: string[] = [];
  for (let segment = 0; segment < maxToolSegments; segment++) {
    subSignal.throwIfAborted();
    const steering = swarm?.takeSteerInput(boardTask.id) ?? [];
    if (steering.length) {
      pendingSteerReceipts.push(...steering.map(input => input.requestId));
      const text = steering.map(input => input.text).join("\n");
      childToolProfile.steer(steering.map(input => input.text));
      const updates = steering.map(input => taskToolRestrictions(input.text));
      noWrite ||= updates.some(limit => limit.noWrite);
      noTerminal ||= noWrite || updates.some(limit => limit.noTerminal);
      messages.push(keepDelegatedFollowUp({ role: "user", content:
        "【本机用户追加指令】仅调整此子任务后续工作。保留已完成的结果；不得重做已完成或结果不明的操作，不扩大原有权限或写入范围。\n" + text }));
      // Only the most recent answer after the follow-up constitutes the new final delivery.
      fullOutput = "";
      continuedDeliverable = "";
      ordinaryContinuations = 0;
    }
    const getSegmentTools = () => {
      const current = childToolProfile.snapshot();
      return noWrite || noTerminal ? Object.fromEntries(Object.entries(current).filter(([name]) => {
        const canonical = name.replaceAll("_", ".");
        if (noWrite && (canonical.startsWith("fs.write") || canonical === "fs.editFile" ||
          ["agent.create", "agent.publishTask"].includes(canonical))) return false;
        return !noTerminal || canonical !== "pty.execCommand";
      })) : current;
    };
    const segmentTools = getSegmentTools();
    let stepStart = fullOutput.length;
    const capture = new StreamContinuationCapture();
    const stream = models.streamWithFallback({
      traceId: taskId, expertId: agent.id, tier: "coding",
      preferredModelId: route?.logicalModelId ?? modelSelection?.preferredModelId,
      reasoningEffort: modelSelection?.reasoningEffort,
      logicalModelId: route?.logicalModelId ?? modelSelection?.logicalModelId ?? (modelSelection?.endpointId?.startsWith("provider:") ? modelSelection.endpointId : undefined),
      strict: route ? true : modelSelection?.strict,
      endpointId: route?.endpointId ?? (modelSelection?.strict === false ? undefined : modelSelection?.endpointId),
      actualModelName: route || modelSelection?.strict === false ? undefined : modelSelection?.actualModelName,
      source: route ? undefined : modelSelection?.source,
      onRoute: (info) => {
        route = info;
        // The SDK path yields between tool steps. A local CLI or
        // Provider-v1 runner owns its internal loop; don't promise a
        // per-step steer there based only on tool event visibility.
        const supported = info.toolEventsObservable === true && !info.endpointId.startsWith("provider:");
        swarm?.setSteerSupported(boardTask.id, supported);
      },
      onRetry: (event) => swarm?.reportProgress({
        boardTaskId: boardTask.id, agentId: agent.id, phase: "自动重试", summary: retryStatus(event)
      }),
      temperature: 0.2, cwd: workspaceRoot,
      allowWrite: !boardTask.writePaths && agent.role !== "lead" && !noWrite && Object.keys(segmentTools).some(name =>
        ["fs_writeFile", "fs_editFile", "fs_writeAsset"].includes(name) || (!noTerminal && name === "pty_execCommand")),
      system: subSystem, contextSources, messages, tools: segmentTools, getStepTools: getSegmentTools,
      ...(subHandoff ? { groupHandoff: subHandoff } : {}),
      maxSteps: daemonConfig.taskNodeMaxSteps, contextManagedSteps: true, lastInputTokens,
      onContextCompacted: () => { lastInputTokens = undefined; }, abortSignal: subSignal
    });
    let finishReason: string | undefined;
    let finished = false;
    let completedToolCalls = 0;
    let subSplitter = new ThinkStreamSplitter();
    const pending = new Map<string, { toolName: string; target?: string }>();
    try {
      for await (const part of stream.fullStream) {
        subSignal.throwIfAborted();
        if (part.type === "error") throw part.error instanceof Error ? part.error : new Error(String(part.error));
        if (pendingSteerReceipts.length &&
          (part.type === "tool-call" || (part.type === "text-delta" && part.textDelta) || part.type === "finish")) {
          swarm?.markSteerDelivered(boardTask.id, pendingSteerReceipts);
          pendingSteerReceipts = [];
        }
        if (part.type === "tool-call") {
          capture.addCall(part.toolCallId, part.toolName, part.args);
          if (typeof part.toolCallId === "string" && typeof part.toolName === "string") {
            pending.set(part.toolCallId, { toolName: part.toolName, target: toolTargetFromArgs(part.args) });
          }
        }
        if (part.type === "tool-result") {
          capture.addResult(part.toolCallId, part.toolName, part.result);
          const id = typeof part.toolCallId === "string" ? part.toolCallId : undefined;
          const meta = id === undefined ? undefined : pending.get(id);
          if (id !== undefined) pending.delete(id);
          if (meta) {
            ledger.push(captureObservedReceipt(meta.toolName, meta.target, part.result, validationJobs));
          }
          if (part.toolName !== "agent.reportProgress" && part.toolName !== "agent_reportProgress") completedToolCalls++;
        }
        if (part.type === "step-finish") {
          let replacement: string | undefined;
          if (typeof part.replacement === "string") {
            subSplitter = new ThinkStreamSplitter();
            replacement = subSplitter.push(part.replacement).text + subSplitter.flush().text;
          }
          if (replacement !== undefined) fullOutput = fullOutput.slice(0, stepStart) + replacement;
          capture.finishStep(true, replacement);
          if (completedToolCalls > 0 && !subSignal.aborted) {
            swarm?.reportProgress({
              boardTaskId: boardTask.id, agentId: agent.id, phase: "执行记录",
              summary: `本阶段已收到 ${completedToolCalls} 次工具调用结果，正在继续处理。`
            });
            completedToolCalls = 0;
          }
          stepStart = fullOutput.length;
        }
        if (part.type === "finish") {
          finished = true;
          if ("finishReason" in part && typeof part.finishReason === "string") finishReason = part.finishReason;
          if (part.usage && typeof part.usage === "object" && typeof part.usage.promptTokens === "number") lastInputTokens = part.usage.promptTokens;
        }
        if (part.type === "text-delta" && typeof part.textDelta === "string") {
          const visible = subSplitter.push(part.textDelta).text;
          fullOutput += visible;
          capture.addText(visible);
        }
      }
      const tail = subSplitter.flush().text;
      if (tail) { fullOutput += tail; capture.addText(tail); }
    } catch (err) {
      subSignal.throwIfAborted();
      // 工具调用写错（参数不合 schema / 工具名不存在）是模型自己的失误：把错误 + 正确参数结构回灌给它自己改，而不是把子任务打挂。
      if (isToolCallFormatError(err)) {
        const budget = toolArgRepairTracker.tryConsume(err);
        if (!budget.allowed) throw budget.failure;
        // 已完成的工具结果原样保留、未拿到结果的补「未执行」，避免模型重放已完成的操作
        messages.push(...capture.messages, ...capture.closeUnfinishedStep(TOOL_CALL_NOT_EXECUTED_RESULT));
        appendToolArgSelfRepairInstruction(messages, buildToolArgSelfRepairMessage({ error: err, tools: segmentTools }));
        swarm?.reportProgress({
          boardTaskId: boardTask.id, agentId: agent.id, phase: "自动纠错",
          summary: `工具调用写错（参数或工具名），已回灌校验原因与参数结构并重试（${budget.consecutive}/${budget.maxConsecutive}）`
        });
        continue;
      }
      throw err;
    }
    toolArgRepairTracker.recordSuccess();
    capture.finishStep();
    if (!capture.safe) throw new Error("子 Agent 工具结果不完整，禁止重放");
    if (capture.lastStepHadTools && finishReason === "stop") finishReason = "tool-calls";
    if (!finished) throw new Error(`子 Agent「${agent.name}」连接中断，无法确认完成`);
    if ((finishReason === "tool-calls" || finishReason === "length") && segment + 1 < maxToolSegments) {
      if (finishReason === "tool-calls" && !capture.lastStepHadTools) throw new Error("子 Agent 工具结果不完整，禁止重放");
      if (finishReason === "length" && ++ordinaryContinuations > 3) throw new Error("子 Agent 输出多次截断，未完成");
      messages.push(...capture.messages);
      if (finishReason === "length") {
        continuedDeliverable += capture.lastText;
        messages.push({ role: "user", content: "输出因长度限制中断。请从中断处继续，不要重复执行已有或结果不明的操作。" });
      } else continuedDeliverable = "";
      continue;
    }
    if (finishReason === "stop" && segment + 1 < maxToolSegments && swarm?.hasSteerInput(boardTask.id)) {
      messages.push(...capture.messages);
      continue;
    }
    swarm?.closeSteering(boardTask.id);
    if (!assessNodeOutput(capture.lastText, { finishReason }).ok) throw new Error(`子 Agent「${agent.name}」未产出有效结果或已达到执行上限`);
    if (agent.role === "lead") {
      const children = await swarm?.waitTasks({ publisherAgentId: agent.id, signal: subSignal, requireClaimant: true });
      if (children && (!children.completed || children.tasks.some((task) => task.status !== "completed"))) {
        throw new Error(`子主控「${agent.name}」仍有未成功完成的下发任务`);
      }
    }
    return { output: fullOutput, deliverable: continuedDeliverable + capture.lastText, receipts: ledger };
  }
  throw new Error(`子 Agent「${agent.name}」达到执行上限，未完成`);
}
