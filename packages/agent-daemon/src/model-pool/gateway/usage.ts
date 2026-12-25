import { isContextBudgetError } from "../../context/compaction.js";
import { daemonDb } from "../../db/sqlite.js";
import { providerRegistry } from "../../model-provider-runtime/global.js";
import { type CandidateEndpoint, isProviderRoute } from "./types.js";

export function markSuccess(ep: CandidateEndpoint) {
  if (isProviderRoute(ep)) {
    providerRegistry.recordSuccess(ep.providerModel.providerId);
    return;
  }
  ep.consecutiveFailures = 0;
  ep.circuitOpenUntil = 0;
}

export function markFailure(ep: CandidateEndpoint, error?: unknown) {
  if (isContextBudgetError(error)) return; // A local context limit is not an endpoint fault.
  if (isProviderRoute(ep)) {
    // ProviderRegistry.generate 已按真实 IPC/上游结果记录失败与熔断；此处不重复计数。
    return;
  }
  // 账户余额不足与通道可用性独立，充值后可立即恢复。
  if (error && typeof error === "object" && "statusCode" in error && error.statusCode === 402) return;
  ep.consecutiveFailures += 1;
  if (ep.consecutiveFailures >= 3) {
    ep.circuitOpenUntil = Date.now() + 60_000;
    console.warn(`[ModelPool] 通道 ${ep.endpointId} 连续异常，已触发 60s 熔断`);
  }
}

export function recordUsage(ep: CandidateEndpoint, params: {
  traceId: string;
  expertId: string;
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  latencyMs: number;
  success: boolean;
}): void {
  daemonDb.recordUsage({
    traceId: params.traceId,
    expertId: params.expertId,
    logicalModelId: ep.logicalModelId,
    endpointId: ep.endpointId,
    inputTokens: params.inputTokens,
    outputTokens: params.outputTokens,
    ...(params.cachedInputTokens !== undefined ? { cachedInputTokens: params.cachedInputTokens } : {}),
    latencyMs: params.latencyMs,
    isSuccess: params.success
  });
}
