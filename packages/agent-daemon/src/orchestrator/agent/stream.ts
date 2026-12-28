import { ThinkStreamSplitter } from "../../model-pool/think-stream.js";
import type { ModelStream } from "../../model-pool/gateway/types.js";
import { toolTargetFromArgs, type ToolLedgerEntry } from "../dependency-handoff.js";
import type { StreamContinuationCapture } from "../stream-continuation.js";
import { captureObservedReceipt } from "./receipts.js";
import { isFileBlock, type FileIssue } from "../../delivery/decision.js";

/** The model protocol ends here. Observers never receive private reasoning or raw tool results. */
export interface StreamObserver {
  text?(text: string, first: boolean): void;
  thinking?(): void;
  replace?(removeChars: number, text: string): void;
  call?(name: string, args: unknown, id?: string): void;
  result?(id: string, receipt?: ToolLedgerEntry): void;
  stepEnd?(): void;
  response?(): void;
  flush?(): void;
}

/** One output per invocation. Only validation job identities and output survive a segment. */
export class AgentStream {
  fullOutput = "";
  lastInputTokens?: number;
  private readonly validationJobs = new Map<string, string>();

  constructor(private readonly observer: StreamObserver) {}

  async consume(stream: ModelStream, capture: StreamContinuationCapture, signal?: AbortSignal) {
    const observer = this.observer;
    let splitter = new ThinkStreamSplitter();
    let start = this.fullOutput.length;
    let sawToolCall = false;
    let sawFinish = false;
    let blocked: FileIssue | undefined;
    let finishReason: string | undefined;
    let responded = false;
    let thinking = false;
    const signalResponse = () => {
      if (!responded) observer.response?.();
      responded = true;
    };
    const markThinking = () => {
      if (!thinking) observer.thinking?.();
      thinking = true;
    };
    const append = (chunk: ReturnType<ThinkStreamSplitter["push"]>) => {
      if (chunk.thinking) markThinking();
      if (!chunk.text) return;
      const first = this.fullOutput.length === start;
      this.fullOutput += chunk.text;
      capture.addText(chunk.text);
      observer.text?.(chunk.text, first);
    };

    for await (const part of stream.fullStream) {
      signal?.throwIfAborted();
      switch (part.type) {
        case "error":
          throw part.error instanceof Error ? part.error : new Error(String(part.error));
        case "reasoning":
          if (part.textDelta) markThinking();
          break;
        case "text-delta":
          if (typeof part.textDelta === "string" && part.textDelta) {
            signalResponse();
            append(splitter.push(part.textDelta));
          }
          break;
        case "tool-call": {
          signalResponse();
          sawToolCall = true;
          capture.addCall(part.toolCallId, part.toolName, part.args);
          const id = typeof part.toolCallId === "string" ? part.toolCallId : undefined;
          if (part.toolName) observer.call?.(part.toolName, part.args, id);
          break;
        }
        case "tool-result": {
          const call = capture.addResult(part.toolCallId, part.toolName, part.result);
          const receipt = call && captureObservedReceipt(
            call.toolName, toolTargetFromArgs(call.args), part.result, this.validationJobs
          );
          if (typeof part.toolCallId === "string") observer.result?.(part.toolCallId, receipt);
          if (receipt?.fileIssue && isFileBlock(receipt.fileIssue)) blocked ??= receipt.fileIssue;
          break;
        }
        case "step-finish": {
          let replacement: string | undefined;
          if (typeof part.replacement === "string") {
            splitter = new ThinkStreamSplitter();
            replacement = splitter.push(part.replacement).text + splitter.flush().text;
            observer.replace?.(this.fullOutput.length - start, replacement);
            this.fullOutput = this.fullOutput.slice(0, start) + replacement;
            splitter = new ThinkStreamSplitter();
          } else {
            // Seal a trailing literal '<' with its own step, before closing the tool exchange.
            append(splitter.flush());
          }
          capture.finishStep(true, replacement);
          observer.stepEnd?.();
          // Drain all tool results in this step, then stop. A policy decision is
          // terminal for this attempt, including on model routes with more steps.
          if (blocked) return { sawToolCall, sawFinish, finishReason, blocked };
          start = this.fullOutput.length;
          break;
        }
        case "finish":
          signalResponse();
          sawFinish = true;
          finishReason = "finishReason" in part ? String(part.finishReason) : "stop";
          if (typeof part.usage?.promptTokens === "number") this.lastInputTokens = part.usage.promptTokens;
          break;
      }
    }
    append(splitter.flush());
    return { sawToolCall, sawFinish, finishReason, blocked };
  }
}
