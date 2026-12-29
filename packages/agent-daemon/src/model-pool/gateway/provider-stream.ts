import { sanitizeModelToolNames } from "../tool-names.js";
import type { ProviderRouteEndpoint, ModelUsage, ModelStreamPart, StreamWithFallbackParams, ModelStream } from "./types.js";
import type { ModelPoolState } from "./state.js";
import { summaryScope } from "./route-context.js";
import { markFailure } from "./usage.js";
import { runProviderCandidate } from "./provider-run.js";

export function providerStream(pool: ModelPoolState, ep: ProviderRouteEndpoint, params: StreamWithFallbackParams, startTime: number): ModelStream {
  const queue: ModelStreamPart[] = [];
  let wake: (() => void) | undefined;
  let done = false;
  const notify = () => { const resolve = wake; wake = undefined; resolve?.(); };
  const resultPromise = runProviderCandidate(pool, ep, {
    onRetry: params.onRetry,
    onBufferedReplay: params.onBufferedReplay,
    system: params.system,
    prompt: params.prompt,
    messages: params.messages,
    temperature: params.temperature,
    tools: params.tools,
    getStepTools: params.getStepTools && (() => sanitizeModelToolNames(params.getStepTools?.()) ?? {}),
    takeSteering: params.takeSteering,
    beforeStep: params.beforeStep,
    maxSteps: params.maxSteps,
    abortSignal: params.abortSignal,
    traceId: params.traceId,
    expertId: params.expertId,
    startedAt: startTime,
    summaryScope: summaryScope(pool, ep, params),
    groupHandoff: params.groupHandoff, contextSources: params.contextSources,
    onText: (delta) => {
      params.onCandidateCommit?.();
      queue.push({ type: "text-delta", textDelta: delta });
      notify();
    },
    onCommit: () => params.onCandidateCommit?.(),
    onCompactingChange: params.onCompactingChange,
    onContextCompacted: params.onContextCompacted,
    onToolEvent: (event) => { queue.push(event); notify(); },
    onStepFinish: (replacement) => {
      // A provider can return only an authoritative replacement at the end
      // of a truncated step. Fence its continuation before the next budget check.
      params.onCandidateCommit?.();
      queue.push({ type: "step-finish", replacement });
      notify();
    }
  }).then((result) => {
    queue.push({
      type: "finish",
      finishReason: "stop",
      usage: {
        promptTokens: result.usage.inputTokens,
        completionTokens: result.usage.outputTokens,
        totalTokens: result.usage.inputTokens + result.usage.outputTokens
      }
    });
    return result;
  }).catch((error) => {
    if (!params.abortSignal?.aborted) markFailure(ep, error);
    queue.push({ type: "error", error });
    throw error;
  }).finally(() => {
    done = true;
    notify();
  });
  // 与 AI SDK 不同，调用方通常只消费 fullStream；避免 rejection 成为未处理 Promise。
  resultPromise.catch(() => undefined);
  const usage: Promise<ModelUsage> = resultPromise.then((result): ModelUsage => ({
    promptTokens: result.usage.inputTokens,
    completionTokens: result.usage.outputTokens,
    totalTokens: result.usage.inputTokens + result.usage.outputTokens
  }));
  // 即使调用方不读取 usage，也不能让单次模型故障变成 unhandled rejection。
  usage.catch(() => undefined);
  async function* fullStream(): AsyncIterable<ModelStreamPart> {
    while (true) {
      while (queue.length > 0) yield queue.shift()!;
      if (done) return;
      await new Promise<void>((resolve) => { wake = resolve; });
    }
  }
  async function* textStream(): AsyncIterable<string> {
    for await (const part of fullStream()) {
      if (part.type === "text-delta") yield String(part.textDelta ?? "");
      else if (part.type === "error") throw part.error instanceof Error ? part.error : new Error(String(part.error));
    }
  }
  return { textStream: textStream(), fullStream: fullStream(), usage: usage as Promise<ModelUsage | undefined> };
}
