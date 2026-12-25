import { timing } from "../../context/turn-timing.js";
import { isContextBudgetError, WindowAdmissionError } from "../../context/compaction.js";
import { HandoffBudgetError } from "../../context/handoff-budget.js";
import { isToolCallFormatError } from "../tool-arg-repair.js";
import {
  type CandidateEndpoint,
  type ModelUsage,
  type ModelStreamPart,
  type StreamWithFallbackParams,
  isProviderRoute,
  type ModelStream
} from "./types.js";

function streamFinishUsage(part: ModelStreamPart): ModelUsage | undefined {
  if (part.type !== "finish" || !part.usage || typeof part.usage !== "object") return undefined;
  const usage = part.usage as Partial<ModelUsage>;
  if (typeof usage.promptTokens !== "number" || typeof usage.completionTokens !== "number") return undefined;
  return {
    promptTokens: usage.promptTokens,
    completionTokens: usage.completionTokens,
    totalTokens: typeof usage.totalTokens === "number"
      ? usage.totalTokens
      : usage.promptTokens + usage.completionTokens
  };
}

/** Eligibility comes from host-side preflight and the original route choice,
 * never from provider error text. Explicit physical routes remain pinned. */
export function terminalBudgetFailure(error: unknown, route?: { strict?: boolean; endpointId?: string }) {
  if (!isContextBudgetError(error) || error instanceof HandoffBudgetError) return false;
  return !(error instanceof WindowAdmissionError && route?.strict === false && !route.endpointId);
}

export function fallbackStream(params: StreamWithFallbackParams, candidates: CandidateEndpoint[], start: (request: StreamWithFallbackParams) => ModelStream): ModelStream {
  const first = candidates[0];
  let committed = false;
  const firstStream = start({
    ...params,
    endpointId: first.endpointId,
    actualModelName: isProviderRoute(first) ? first.providerModel.actualModelName : first.actualModelName,
    preferredModelId: first.logicalModelId,
    logicalModelId: first.logicalModelId,
    strict: true,
    onCandidateCommit: () => { committed = true; params.onCandidateCommit?.(); }
  });
  const fallbackParams = {
    ...params,
    endpointId: undefined,
    actualModelName: undefined,
    source: undefined,
    preferredModelId: params.preferredModelId,
    logicalModelId: params.logicalModelId
  };
  let resolveUsage!: (usage: ModelUsage) => void;
  let rejectUsage!: (error: unknown) => void;
  const usage = new Promise<ModelUsage>((resolve, reject) => {
    resolveUsage = resolve;
    rejectUsage = reject;
  });
  usage.catch(() => undefined);
  async function* fullStream(): AsyncIterable<ModelStreamPart> {
    let failedBeforeCommit: unknown;
    try {
      for await (const part of firstStream.fullStream) {
        if (part.type === "error") throw part.error instanceof Error ? part.error : new Error(String(part.error));
        const finishUsage = streamFinishUsage(part as ModelStreamPart);
        if (finishUsage) resolveUsage(finishUsage);
        if (part.type === "text-delta" || (part.type === "tool-call" && "toolName" in part)) {
          committed = true;
          params.onCandidateCommit?.();
        }
        yield part as ModelStreamPart;
      }
      return;
    } catch (error) {
      // 工具调用写错（参数不合 schema / 工具名不存在）是模型自己的失误，不是通道故障：
      // 换通道再问一遍只会白花 N 次模型调用，直接抛回上层，由编排器把「参数结构 + 校验错误」回灌给模型自愈重试。
      if (isToolCallFormatError(error) || terminalBudgetFailure(error, params)) {
        rejectUsage(error);
        throw error;
      }
      if (committed || params.abortSignal?.aborted) {
        rejectUsage(error);
        throw error;
      }
      failedBeforeCommit = error;
    }
    for (let index = 1; index < candidates.length; index++) {
      const ep = candidates[index];
      timing()?.fallback();
      params.onRoute?.({ endpointId: ep.endpointId, logicalModelId: ep.logicalModelId, toolEventsObservable: isProviderRoute(ep) || ep.providerType !== "local-cli" });
      let candidateCommitted = false;
      try {
        const remaining = start({
          ...fallbackParams,
          endpointId: ep.endpointId,
          actualModelName: isProviderRoute(ep) ? ep.providerModel.actualModelName : ep.actualModelName,
          preferredModelId: ep.logicalModelId,
          logicalModelId: ep.logicalModelId,
          strict: true,
          onCandidateCommit: () => { candidateCommitted = true; }
        });
        for await (const part of remaining.fullStream) {
          if (part.type === "error") throw part.error instanceof Error ? part.error : new Error(String(part.error));
          const finishUsage = streamFinishUsage(part as ModelStreamPart);
          if (finishUsage) resolveUsage(finishUsage);
          if (part.type === "text-delta" || (part.type === "tool-call" && "toolName" in part)) {
            candidateCommitted = true;
          }
          yield part as ModelStreamPart;
        }
        return;
      } catch (error) {
        if (isToolCallFormatError(error) || terminalBudgetFailure(error, params)) {
          rejectUsage(error);
          throw error;
        }
        if (candidateCommitted || params.abortSignal?.aborted) {
          rejectUsage(error);
          throw error;
        }
        failedBeforeCommit = error;
      }
    }
    rejectUsage(failedBeforeCommit);
    yield { type: "error", error: failedBeforeCommit };
  }
  async function* textStream(): AsyncIterable<string> {
    for await (const part of fullStream()) {
      if (part.type === "text-delta") yield String(part.textDelta ?? "");
      if (part.type === "error") throw part.error instanceof Error ? part.error : new Error(String(part.error));
    }
  }
  return { textStream: textStream(), fullStream: fullStream(), usage: usage as Promise<ModelUsage | undefined> };
}
