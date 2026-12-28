import { sanitizeModelToolNames } from "../tool-names.js";
import { cloudSession } from "../../system/cloud-session.js";
import { engineSettings } from "../../system/settings.js";
import { type StreamWithFallbackParams, isProviderRoute, type ModelStream } from "./types.js";
import type { ModelPoolState } from "./state.js";
import { resolveCandidateEndpoints, forEffort } from "./routing.js";
import { endpointEfforts, resolveAdvisoryEffort } from "../reasoning-effort.js";
import { fallbackStream } from "./stream-fallback.js";
import { providerStream } from "./provider-stream.js";
import { localStream } from "./local-stream.js";
import { sdkStream } from "./sdk-stream.js";

export function streamWithFallback(pool: ModelPoolState, params: StreamWithFallbackParams): ModelStream {
  // 工具名在这里统一规范化：任何通道（官方 SDK 或第三方 Provider）都不会收到非法 function.name。
  params = { ...params, tools: sanitizeModelToolNames(params.tools) };
  const hasTools = Boolean(params.tools && Object.keys(params.tools).length > 0);
  let rawCandidates = resolveCandidateEndpoints(pool, {
    endpointId: params.endpointId,
    actualModelName: params.actualModelName,
    source: params.source,
    tier: params.tier,
    preferredModelId: params.preferredModelId ?? (params.strict ? params.logicalModelId : undefined),
    logicalModelId: params.logicalModelId,
    strict: params.strict,
    requiredCapability: hasTools ? "tool_use" : params.tier === "vision" ? "vision" : undefined
  });
  if (params.isolatedTextOnly) {
    // Restrict candidates BEFORE route selection, including after a user changes a Bot's model.
    // Never fall through to a different endpoint, process or paid provider on error.
    const hidden = new Set(engineSettings.get().models.hiddenIds);
    if (hasTools || params.cwd || params.allowWrite || !params.strict || params.contextOwner || params.ociraSessionId) {
      throw new Error("隔离智能体只支持单轮文本请求");
    }
    rawCandidates = rawCandidates.filter((ep) => !isProviderRoute(ep)
      && ep.providerType !== "local-cli" && !ep.extraConfig?.localAppKind
      && !hidden.has(ep.endpointId) && !hidden.has(ep.logicalModelId)
      && (ep.providerType !== "official-cloud" || (pool.cloudModels.has(ep.logicalModelId)
        && ep.baseUrl === `${cloudSession.getCloudUrl()}/v1/ai`)));
  }
  const canLocalCliEdit = Boolean(params.cwd && params.allowWrite);
  // A pinned text-only Bot must not send images to a different service.
  // Auto may fall back, but only to routes that actually advertise vision.
  const visionCandidates = params.tier !== "vision" ? rawCandidates : rawCandidates.filter((ep) =>
    isProviderRoute(ep) ? ep.providerModel.capabilities.includes("vision")
      : pool.logicalModels.get(ep.logicalModelId)?.capabilities.includes("vision"));
  if (params.tier === "vision" && !visionCandidates.length) {
    throw new Error(params.strict
      ? "已锁定的模型没有可用的视觉通道，未发送图片。请改选支持视觉的模型。"
      : "当前没有可用的视觉模型，请在模型管理中配置支持图片识别的通道。");
  }
  const candidates = forEffort(pool, visionCandidates.filter(
    (ep) => !hasTools || isProviderRoute(ep) || ep.providerType !== "local-cli" || canLocalCliEdit ||
      // Pinned local Codex has its own read-only sandbox. This path cannot execute
      // host tools and is only for a managed, explicitly non-writing analysis step.
      (params.readOnlyGroupAnalysis && !params.allowWrite && params.groupHandoff && params.cwd &&
        params.strict && params.source === "local" && params.endpointId === ep.endpointId && ep.extraConfig?.cliKind === "codex")
  ), params.reasoningEffort);

  if (candidates.length === 0) {
    const onlyLocalCli = hasTools && rawCandidates.some((ep) => !isProviderRoute(ep) && ep.providerType === "local-cli");
    if (onlyLocalCli) {
      throw new Error("本机 CLI 可用于对话和规划。执行任务需要调用平台工具，请在 Bot 设置中选择支持工具调用的模型。");
    }
    if (params.source === "local") {
      throw new Error("所选本机模型通道已停用或暂时不可用，请检查本机应用登录状态和模型池设置。");
    }
    throw new Error(
      params.endpointId
        ? "本轮选定的模型不可用，请检查模型列表"
        : params.strict && params.preferredModelId
          ? `[ModelPool] 已锁定模型 "${params.preferredModelId}"，但其无可用健康通道（未配置 Key / 已禁用 / 熔断中）`
          : "[ModelPool] 无可用健康模型通道，请在模型池配置 API Key，或在 Bot 设置中选择本机已安装的 Codex / Claude Code 等引擎"
    );
  }

  // 仅在首个模型尚未产生文本或工具调用时允许透明切换，避免重复执行副作用。
  if (!params.strict && candidates.length > 1) {
    return fallbackStream(params, candidates, request => streamWithFallback(pool, request));
  }

  const ep = candidates[0];
  if (!isProviderRoute(ep) && ep.providerType === "local-cli") return localStream(pool, ep, params);
  const effectiveEffort = params.reasoningEffort && params.reasoningEffort !== "default"
    ? params.reasoningEffort
    : (!isProviderRoute(ep)
      ? resolveAdvisoryEffort(endpointEfforts(ep, pool.cloudModels.get(ep.logicalModelId)), params.advisoryReasoningEffort)
      : undefined);
  const resolvedParams = effectiveEffort && effectiveEffort !== params.reasoningEffort
    ? { ...params, reasoningEffort: effectiveEffort }
    : params;
  resolvedParams.onRoute?.({ endpointId: ep.endpointId, logicalModelId: ep.logicalModelId, toolEventsObservable: true });
  const startTime = Date.now();
  return isProviderRoute(ep) ? providerStream(pool, ep, resolvedParams, startTime) : sdkStream(pool, ep, resolvedParams, startTime, hasTools);
}
