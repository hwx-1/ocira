import { ThinkStreamSplitter } from "../../model-pool/think-stream.js";
import { toolTargetFromArgs } from "../dependency-handoff.js";
import type { StreamContinuationCapture } from "../stream-continuation.js";
import type { ModelStream } from "../../model-pool/gateway/types.js";
import type { AgentLoopInput } from "./contracts.js";
import { isReadOnlyTool, captureObservedReceipt } from "./receipts.js";
import { describeToolCall } from "./progress.js";

/** One turn retains tool targets and validation jobs across model continuations. */
export class AgentStream {
  fullOutput = "";
  lastInputTokens?: number;
  private readonly pendingToolTargets = new Map<string, { toolName: string; target?: string }>();
  private readonly validationJobs = new Map<string, string>();

  step(input: AgentLoopInput, capture: StreamContinuationCapture) {
    const { taskId, node, expert, broadcast } = input;
    const { pendingToolTargets, validationJobs } = this;
    let sawToolCall = false;
    let sawFinish = false;
    let finishReason: string | undefined;
    let stepStart = this.fullOutput.length;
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
    const consume = async (stream: ModelStream) => {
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
              textCorrection: { removeChars: this.fullOutput.length - stepStart, text: replacement }
            });
            this.fullOutput = this.fullOutput.slice(0, stepStart) + replacement;
            thinkSplitter = new ThinkStreamSplitter();
          }
          capture.finishStep(true, replacement);
          stepStart = this.fullOutput.length;
          continue;
        }
        if (part.type === "finish") {
          sawFinish = true;
          // The local CLI gateway emits an explicit finish after its process and usage have settled.
          // New adapters must return a recognized reason to the scheduler.
          finishReason = "finishReason" in part ? String(part.finishReason) : "stop";
          if (part.usage && typeof part.usage === "object" && typeof part.usage.promptTokens === "number") this.lastInputTokens = part.usage.promptTokens;
          continue;
        }
        if (part.type !== "text-delta") continue;
        const split = thinkSplitter.push(part.textDelta);
        if (split.thinking) {
          flushText();
          markThinking();
        }
        if (split.text) {
          const first = this.fullOutput.length === stepStart;
          this.fullOutput += split.text;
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
        this.fullOutput += tail.text;
        capture.addText(tail.text);
        pendingText += tail.text;
      }
      return { sawToolCall, sawFinish, finishReason };
    };
    return { consume, flushBuffers };
  }
}
