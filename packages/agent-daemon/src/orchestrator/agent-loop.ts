import type { CoreMessage, CoreTool } from "ai";
import { expandExpertCapabilities, type ExpertConfig, type ModelRetryEvent, type ReasoningEffort } from "@myagent/protocol-sdk";
import { daemonConfig } from "../config.js";
import { modelPool } from "../model-pool/gateway.js";
import { ThinkStreamSplitter } from "../model-pool/think-stream.js";
import {
  TOOL_CALL_NOT_EXECUTED_RESULT,
  ToolArgSelfRepairTracker,
  appendToolArgSelfRepairInstruction,
  buildToolArgSelfRepairMessage,
  isToolCallFormatError
} from "../model-pool/tool-arg-repair.js";
import type { ContextSource } from "../model-pool/context-sources.js";
import type { GroupHandoff } from "../model-pool/handoff-budget.js";
import { classifyToolReceipt, toolTargetFromArgs, type ToolLedgerEntry } from "./dependency-handoff.js";
import { isIntroOnlyOutput } from "./output-guards.js";
import { StreamContinuationCapture } from "./stream-continuation.js";
import { SELECT_TOOL_PROFILE } from "./tool-profile.js";

/** 用户在客户端显式选择的模型（覆盖专家默认偏好）；strict=true 时故障不降级 */
export interface TaskModelSelection {
  reasoningEffort?: ReasoningEffort;
  preferredModelId?: string;
  strict?: boolean;
  endpointId?: string;
  /** 路由前的逻辑模型 ID；Provider 与 Auto fallback 需要它，endpointId 可能是物理通道。 */
  logicalModelId?: string;
  actualModelName?: string;
  displayName?: string;
  source?: "official" | "byok" | "local";
}

/** One execution, with already-scoped tools. No scheduler, task mutation API or credentials. */
export interface AgentLoopInput {
  taskId: string;
  round: number;
  prompt: string;
  signal?: AbortSignal;
  workspaceRoot: string;
  systemPrompt: string;
  structuredHistory?: CoreMessage[];
  groupHandoff?: GroupHandoff;
  contextSources?: readonly ContextSource[];
  modelSelection?: TaskModelSelection;
  expert: Pick<ExpertConfig, "id" | "modelPreference">;
  allowWrite: boolean;
  tools: Record<string, CoreTool>;
  getStepTools?: () => Record<string, CoreTool>;
  onSteering?: (updates: string[]) => void;
  node: {
    id: string;
    title: string;
    toolEventsObservable?: boolean;
    mayHaveSideEffects?: boolean;
    toolLedger?: ToolLedgerEntry[];
    requestedUserInput?: boolean;
    askedQuestionsText?: string;
  };
  broadcast: (event: Record<string, unknown>) => void;
  progress: (chunk: string, retry?: ModelRetryEvent) => void;
  consumeSteeringMessages?: (taskId: string) => string[];
}

export interface AgentLoopResult {
  fullOutput: string;
  finalText: string;
  continuedBody: string;
  finishReason?: string;
}

export function retryStatus({ phase, reason, attempt, limit, delayMs }: ModelRetryEvent) {
  const cause = phase === "stream" ? "模型响应中断" : "模型请求暂时失败";
  return `\n↻ [自动重试 ${attempt}/${limit}] ${cause}（${reason}），${(delayMs / 1000).toFixed(1)} 秒后重连，保留已完成的步骤。\n`;
}

const READ_ONLY_TOOLS = new Set<string>([
  ...expandExpertCapabilities(["read", "git"]),
  "fs.listDir",
  "plan.update",
  "history.readRound",
  SELECT_TOOL_PROFILE,
  "user.ask",
  "skill_host_read",
  "skill_host_readResource"
]);
export const isReadOnlyTool = (name: string) => {
  const normalized = name.replaceAll("_", ".");
  return READ_ONLY_TOOLS.has(name) || READ_ONLY_TOOLS.has(normalized);
};

export function captureObservedReceipt(toolName: string, target: string | undefined, result: unknown, validationJobs: Map<string, string>) {
  const normalizedTool = toolName.replaceAll("_", ".");
  const obj = result && typeof result === "object" ? result as Record<string, unknown> : undefined;
  if (normalizedTool === "pty.execCommand" && obj?.status === "running" &&
    typeof obj.jobId === "string" && target) validationJobs.set(obj.jobId, target);
  return classifyToolReceipt(toolName, target, result,
    target && (normalizedTool === "job.status" || normalizedTool === "job.output") ? validationJobs.get(target) : undefined);
}

const CONTINUATION_NUDGE =
  "上一段只有开场白。请沿用已取得的工具结果，继续完成本节点任务，不要重复有副作用的操作。" +
  "完成后直接给出精炼结论（有改动/验证时简述结果，无则省略）。不要只回复打算做什么。";

/** 把工具调用转换成可读的阶段性进展文案，供桌面端实时汇报 */
function describeToolCall(toolName: string, args: unknown): string {
  const normalized = toolName.replace(/_/g, ".");
  const record = args && typeof args === "object" ? (args as Record<string, unknown>) : {};
  const str = (key: string) => (typeof record[key] === "string" ? record[key].trim() : "");
  const target = str("filePath") || str("path") || str("dirPath") || str("command") || str("query") || str("pattern") || str("url");
  const shortTarget = target.length > 72 ? `${target.slice(0, 69)}...` : target;

  if (normalized === "fs.readFiles" && Array.isArray(record.files)) return `读取 ${record.files.length} 个文件`;
  if (normalized.includes("readFile") || normalized.includes("read.file")) {
    return shortTarget ? `读取文件 ${shortTarget}` : "读取文件";
  }
  if (normalized.includes("editFile") || normalized.includes("edit.file")) {
    return shortTarget ? `精准编辑 ${shortTarget}` : "精准编辑文件";
  }
  if (normalized.includes("writeFile") || normalized.includes("write.file")) {
    return shortTarget ? `写入文件 ${shortTarget}` : "写入文件";
  }
  if (normalized.includes("listDir") || normalized.includes("list.dir")) {
    return shortTarget ? `浏览目录 ${shortTarget}` : "浏览目录";
  }
  if (toolName === SELECT_TOOL_PROFILE) return "按需加载工具";
  if (normalized.includes("plan.update")) {
    return "更新执行计划";
  }
  if (normalized.includes("user.ask")) {
    return "向用户确认关键问题";
  }
  if (normalized.includes("search") || normalized.includes("grep") || normalized.includes("find")) {
    return shortTarget ? `检索内容 ${shortTarget}` : "检索代码与文件";
  }
  if (normalized.includes("exec") || normalized.includes("shell") || normalized.includes("terminal") || normalized.includes("pty")) {
    return shortTarget ? `执行命令 ${shortTarget}` : "执行终端命令";
  }
  if (normalized.includes("git")) {
    return shortTarget ? `检查 Git 状态 (${shortTarget})` : `执行 Git 操作 (${toolName})`;
  }
  if (normalized.includes("skill")) {
    return shortTarget ? `加载技能 ${shortTarget}` : "加载技能说明";
  }
  return shortTarget ? `调用工具 ${toolName}（${shortTarget}）` : `调用工具 ${toolName}`;
}

/** Run exactly one node. Completion checks and dependent scheduling stay with the caller. */
export async function runAgentLoop(input: AgentLoopInput): Promise<AgentLoopResult> {
  const {
    taskId, node, expert, modelSelection, workspaceRoot, signal: abortSignal, prompt,
    systemPrompt, structuredHistory, groupHandoff, tools, broadcast, progress, consumeSteeringMessages
  } = input;
  let fullOutput = "";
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
  let lastInputTokens: number | undefined;
  const pendingToolTargets = new Map<string, { toolName: string; target?: string }>();
  const validationJobs = new Map<string, string>();

  for (let attempt = 0; ; attempt++) {
    abortSignal?.throwIfAborted();
    let sawToolCall = false;
    let sawFinish = false;
    let compacting = false;
    let stepStart = fullOutput.length;
    finishReason = undefined;
    const capture = new StreamContinuationCapture();
    const stepTools = forceFinalSummary ? {} : input.getStepTools?.() ?? tools;
    const stream = modelPool.streamWithFallback({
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
        flushBuffers();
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
      maxSteps,
      contextManagedSteps: true,
      lastInputTokens,
      onCompactingChange: (active) => {
        compacting = active;
        broadcast({
          type: "dag.node_update", taskId, nodeId: node.id, expertId: expert.id,
          status: "running", chunkKind: "status", contextCompacting: active, timestamp: Date.now()
        });
      },
      onContextCompacted: () => { lastInputTokens = undefined; },
      abortSignal
    });

    let reasoningSeen = false;
    let pendingText = "";
    let flushTimer: NodeJS.Timeout | null = null;
    let thinkSplitter = new ThinkStreamSplitter();
    const clearFlushTimer = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
    };
    // Preserve the presence of a reasoning phase for progress/latency, never
    // persist provider-private reasoning text in task events or transcripts.
    const markThinking = () => {
      if (reasoningSeen) return;
      reasoningSeen = true;
      broadcast({
        type: "dag.node_update", taskId, nodeId: node.id, expertId: expert.id,
        title: node.title, status: "running", thinkingChunk: "正在推理…"
      });
    };
    const flushText = () => {
      if (!pendingText) return;
      const chunk = pendingText;
      pendingText = "";
      broadcast({
        type: "dag.node_update",
        taskId,
        nodeId: node.id,
        expertId: expert.id,
        title: node.title,
        status: "running",
        chunkKind: "text",
        outputChunk: chunk
      });
    };
    const flushBuffers = () => {
      clearFlushTimer();
      flushText();
    };
    const scheduleFlush = () => {
      if (flushTimer) return;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        flushText();
      }, 50);
    };

    // fullStream 显式处理 error / reasoning / tool-call / text-delta：
    // 首个正文片段即时发送，此后 50ms 微批合流，避免为每个 token 单独落库。
    try {
      for await (const part of stream.fullStream) {
        if (part.type === "error") {
          flushBuffers();
          throw part.error instanceof Error ? part.error : new Error(String(part.error));
        }
        if (part.type === "reasoning" && "textDelta" in part && typeof part.textDelta === "string" && part.textDelta) {
          flushText();
          markThinking();
          continue;
        }
        if (part.type === "tool-call" && "toolName" in part && typeof part.toolName === "string") {
          sawToolCall = true;
          if (!isReadOnlyTool(part.toolName)) node.mayHaveSideEffects = true;
          const toolArgs = "args" in part ? part.args : undefined;
          const toolCallId = "toolCallId" in part && typeof part.toolCallId === "string" ? part.toolCallId : undefined;
          if (toolCallId) pendingToolTargets.set(toolCallId, { toolName: part.toolName, target: toolTargetFromArgs(toolArgs) });
          capture.addCall(toolCallId, part.toolName, toolArgs);
          flushBuffers();
          broadcast({
            type: "dag.node_update",
            taskId,
            nodeId: node.id,
            expertId: expert.id,
            title: node.title,
            status: "running",
            phase: describeToolCall(part.toolName, toolArgs),
            ...(toolCallId ? { toolCallId } : {}),
            timestamp: Date.now()
          });
          continue;
        }
        // 工具返回：前端据此把对应步骤从「进行中」切到「完成 / 失败」，并计算单步耗时
        if ((part as { type: string }).type === "tool-result") {
          flushBuffers();
          const resultPart = part as unknown as { toolCallId?: unknown; toolName?: unknown; result?: unknown };
          const toolCallId = typeof resultPart.toolCallId === "string" ? resultPart.toolCallId : "";
          const result = resultPart.result;
          capture.addResult(resultPart.toolCallId, resultPart.toolName, result);
          const meta = toolCallId ? pendingToolTargets.get(toolCallId) : undefined;
          if (toolCallId) pendingToolTargets.delete(toolCallId);
          const resolvedToolName = meta?.toolName ?? (typeof resultPart.toolName === "string" ? resultPart.toolName : "tool");
          const receipt = captureObservedReceipt(resolvedToolName, meta?.target, result, validationJobs);
          // Unmatched receipts may appear only in interrupted/opaque adapters;
          // they cannot be used as validation evidence.
          if (meta) node.toolLedger?.push(receipt);
          if (toolCallId) {
            broadcast({
              type: "dag.node_update",
              taskId,
              nodeId: node.id,
              expertId: expert.id,
              title: node.title,
              status: "running",
              toolCallId,
              toolStatus: receipt.status === "ok" || receipt.status === "pending" ? "completed" : "failed",
              timestamp: Date.now()
            });
          }
          continue;
        }
        if (part.type === "step-finish") {
          // Keep interrupted text in the live log only. A new answer may be shorter or change direction.
          let replacement: string | undefined;
          if (typeof part.replacement === "string") {
            const clean = new ThinkStreamSplitter();
            replacement = clean.push(part.replacement).text + clean.flush().text;
            flushBuffers();
            broadcast({
              type: "dag.node_update", taskId, nodeId: node.id, expertId: expert.id, status: "running",
              textCorrection: { removeChars: fullOutput.length - stepStart, text: replacement }
            });
            fullOutput = fullOutput.slice(0, stepStart) + replacement;
            thinkSplitter = new ThinkStreamSplitter();
          }
          capture.finishStep(true, replacement);
          stepStart = fullOutput.length;
          continue;
        }
        if (part.type === "finish") {
          sawFinish = true;
          // The local CLI gateway emits an explicit finish after its process and usage have settled.
          // New adapters must return a recognized reason to the scheduler.
          finishReason = "finishReason" in part ? String(part.finishReason) : "stop";
          if (part.usage && typeof part.usage === "object" && typeof part.usage.promptTokens === "number") lastInputTokens = part.usage.promptTokens;
          continue;
        }
        if (part.type !== "text-delta") continue;
        const split = thinkSplitter.push(part.textDelta);
        if (split.thinking) {
          flushText();
          markThinking();
        }
        if (split.text) {
          const first = fullOutput.length === stepStart;
          fullOutput += split.text;
          capture.addText(split.text);
          pendingText += split.text;
          if (first || pendingText.length >= 256) {
            clearFlushTimer();
            flushText();
          } else {
            scheduleFlush();
          }
        }
      }
      const tail = thinkSplitter.flush();
      if (tail.thinking) markThinking();
      if (tail.text) {
        fullOutput += tail.text;
        capture.addText(tail.text);
        pendingText += tail.text;
      }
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
      flushBuffers();
    }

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
      // 对标 Codex 实时纠偏（steer）：在工具步之间将用户新补充直接注入当前对话，保留全部已读与已改上下文。
      const steered = consumeSteeringMessages?.(taskId) ?? [];
      if (steered.length > 0) {
        input.onSteering?.(steered);
        const steerText = steered.map((s) => s.trim()).filter(Boolean).join("\n");
        if (steerText) {
          messages.push({ role: "user", content: `【用户实时纠偏指令】请在保留已完成工作的前提下立即调整后续步骤：\n${steerText}` });
          progress(`\n🧭 [收到实时引导] 已将用户新指示注入当前执行上下文。\n`);
        }
      }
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
