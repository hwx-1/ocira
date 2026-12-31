import type { LogicalModel, ReasoningEffort, TaskModelChoice, TaskModelOption } from "@myagent/protocol-sdk";
import { providerRegistry } from "../../model-provider-runtime/global.js";
import { engineSettings } from "../../system/settings.js";
import { endpointEfforts } from "../reasoning-effort.js";
import { type ProviderEndpoint, type CandidateEndpoint, isProviderRoute } from "./types.js";
import type { ModelPoolState } from "./state.js";

export function taskModelSource(ep: CandidateEndpoint): TaskModelOption["source"] | undefined {
  if (isProviderRoute(ep)) return "byok";
  if (ep.platformFetch) return "platform";
  if (ep.providerType === "local-cli" || ep.extraConfig?.localAppKind) return "local";
  return ep.providerType === "official-cloud" ? "official" : "byok";
}

export function personalWindow(ep: ProviderEndpoint, model: LogicalModel): number | undefined {
  // Old personal models always persisted 128k without asking the user. Never
  // confuse that placeholder with an explicitly declared 128k context window.
  const declared = ep.extraConfig?.personalWindowDeclared ?? (model.contextWindow !== 128_000);
  return declared ? model.contextWindow : undefined;
}

/** 不能把同样归类为 BYOK 的环境变量、插件、内置/共享通道当作个人模型。 */
export function personalConfig(pool: ModelPoolState, ep: ProviderEndpoint, model: LogicalModel): TaskModelOption["personal"] {
  if (model.builtIn || model.official || ep.official || ep.extraConfig?.localAppKind ||
      !model.id.startsWith("personal-") || ep.endpointId !== `ep-${model.id}` ||
      !ep.baseUrl || !(ep.providerType === "openai-compatible" || ep.providerType === "google" || ep.providerType === "anthropic") ||
      pool.endpoints.some((other) => other !== ep && other.logicalModelId === model.id)) return;
  return { providerType: ep.providerType, baseUrl: ep.baseUrl, contextWindow: personalWindow(ep, model) };
}

export function getTaskModels(pool: ModelPoolState): TaskModelOption[] {
  const result: TaskModelOption[] = [];
  // 设置页「构成 → 模型能力筛选」：被隐藏的模型不进任务模型池（手动选择与 Auto 都不会命中）
  const hidden = new Set(engineSettings.get().models.hiddenIds);
  const listed = new Set<string>();
  for (const ep of pool.endpoints) {
    const model = pool.logicalModels.get(ep.logicalModelId);
    const cloud = pool.cloudModels.get(ep.logicalModelId);
    const source = taskModelSource(ep);
    if (!model || !source) continue;
    if (hidden.has(ep.endpointId) || hidden.has(ep.logicalModelId)) continue;
    if (ep.endpointId === "ep-local-ollama" && !process.env.OLLAMA_BASE_URL) continue;
    listed.add(model.id);
    const supportsAgent = model.capabilities.includes("tool_use")
      && (source !== "official" || model.capabilities.includes("structured_output"));
    const unavailableReason = !ep.enabled ? "通道暂不可用"
      : ep.circuitOpenUntil > Date.now() ? "通道故障恢复中"
      : !supportsAgent ? "需要工具调用和结构化规划能力" : undefined;
    result.push({
      id: ep.endpointId, displayName: model.displayName, actualModelName: ep.actualModelName,
      logicalModelId: model.id,
      platformAccountId: ep.platformAccountId,
      platformLabel: ep.platformName,
      personal: personalConfig(pool, ep, model),
      upstreamModelIds: cloud?.upstream_model_ids,
      reasoningEfforts: endpointEfforts(ep, cloud),
      source, capabilities: model.capabilities,
      // 官方云条目用云网关价格档；自带 Key 的内置模型沿用目录里的价格档（仅展示，不影响 Auto）
      priceTier: source === "official" ? cloud?.price_tier : model.priceTier,
      pricing: source === "official" ? cloud?.pricing : undefined,
      enabled: ep.enabled, available: !unavailableReason, unavailableReason
    });
  }

  // 目录层「待激活」：没配通道的内置 / 自定义模型也要出现在选择器里（禁选 + 引导去供给），
  // 而不是静默消失。id 用 pending: 前缀，避免与真实通道 id 冲突。
  for (const model of pool.logicalModels.values()) {
    if (listed.has(model.id) || hidden.has(model.id)) continue;
    const endpoints = pool.endpoints.filter((ep) => ep.logicalModelId === model.id);
    let reason = "待激活：去模型池配 Key";
    if (endpoints.length > 0) {
      // 已有通道却没进选择器：只可能是 Ollama 未配置；其余是通道被隐藏，按隐藏处理
      const ollamaSkipped = endpoints.some(
        (ep) => ep.endpointId === "ep-local-ollama" && !process.env.OLLAMA_BASE_URL
      );
      if (!ollamaSkipped) continue;
      reason = "待激活：安装并启动 Ollama（或设置 OLLAMA_BASE_URL）";
    }
    result.push({
      id: `pending:${model.id}`,
      displayName: model.displayName,
      actualModelName: model.id,
      logicalModelId: model.id,
      source: model.official ? "official" : "byok",
      capabilities: model.capabilities,
      priceTier: model.priceTier,
      enabled: false,
      available: false,
      unavailableReason: reason
    });
  }
  // 第三方进程 Provider 只合并到展示/选择快照，不写入官方 logical_models 或云计费。
  for (const providerModel of providerRegistry.taskModels()) {
    if (hidden.has(providerModel.logicalModelId)) continue;
    result.push({
      id: providerModel.logicalModelId,
      logicalModelId: providerModel.logicalModelId,
      displayName: providerModel.displayName,
      actualModelName: providerModel.actualModelName,
      source: "byok",
      providerId: providerModel.providerId,
      capabilities: providerModel.capabilities,
      enabled: providerModel.enabled,
      available: providerModel.available,
      unavailableReason: providerModel.unavailableReason
    });
  }
  return result;
}

/** Optional chat exports must not disqualify a user's selected text-only model or local CLI. */
export function supportsChatTools(pool: ModelPoolState, selection?: { endpointId?: string; preferredModelId?: string; logicalModelId?: string }): boolean {
  const modelId = selection?.preferredModelId ?? selection?.logicalModelId;
  const endpoint = selection?.endpointId
    ? pool.endpoints.find(ep => ep.endpointId === selection.endpointId)
    : modelId && pool.endpoints.find(ep => ep.logicalModelId === modelId && ep.enabled);
  if (endpoint && endpoint.providerType === "local-cli") return false;
  const id = endpoint ? endpoint.logicalModelId : modelId;
  if (!id) return true;
  const model = pool.logicalModels.get(id) ?? providerRegistry.taskModels().find(item => item.logicalModelId === id);
  return !model || model.capabilities.includes("tool_use");
}

/** Resolve the declared context window for a task model selection when known, without falling back to a guess. */
export function resolveSelectionContextWindow(
  pool: ModelPoolState,
  selection?: { endpointId?: string; preferredModelId?: string; logicalModelId?: string }
): number | undefined {
  const modelId = selection?.preferredModelId ?? selection?.logicalModelId;
  const endpoint = selection?.endpointId
    ? pool.endpoints.find(ep => ep.endpointId === selection.endpointId)
    : modelId && pool.endpoints.find(ep => ep.logicalModelId === modelId && ep.enabled);
  const id = endpoint ? endpoint.logicalModelId : modelId;
  if (!id) return undefined;
  const logical = pool.logicalModels.get(id);
  if (logical) {
    if (endpoint && logical.id.startsWith("personal-")) return personalWindow(endpoint, logical);
    if (endpoint && ["ollama", "lm-studio"].includes(endpoint.extraConfig?.localAppKind ?? "")) return undefined;
    return Number.isSafeInteger(logical.contextWindow) && logical.contextWindow > 0 ? logical.contextWindow : undefined;
  }
  const providerModel = providerRegistry.taskModels().find(item => item.logicalModelId === id);
  return providerModel && Number.isSafeInteger(providerModel.contextWindow) && (providerModel.contextWindow ?? 0) > 0
    ? providerModel.contextWindow
    : undefined;
}

/** 单聊和群聊共用 Bot 的选择。已接入本机应用时，默认对话也不能在故障时转到计费云。 */
export function selectBotModel(pool: ModelPoolState, preferredModelId?: string | null, effort?: ReasoningEffort) {
  const id = preferredModelId?.trim();
  const local = pool.endpoints.filter((ep) => taskModelSource(ep) === "local");
  let matches = id ? local.filter((ep) => ep.logicalModelId === id) : local;
  if (id && !matches.length && !pool.logicalModels.has(id)) {
    // 旧版选「本机默认」时保存 local-<kind>，却把 CLI 配置里的具体型号导入为另一 ID。
    // 仅有一个同应用通道时可以还原，多个型号时不能猜测，更不能改用云模型。
    const legacy = local.filter((ep) => ep.extraConfig?.cliKind && id === `local-${ep.extraConfig.cliKind}`);
    if (legacy.length === 1) matches = legacy;
  }
  const now = Date.now();
  const selected = matches.find((ep) => ep.enabled && ep.circuitOpenUntil <= now) ?? matches[0];
  if (!selected) return id ? {
    preferredModelId: id, strict: true,
    ...(effort && effort !== "default" ? { reasoningEffort: effort } : {})
  } : undefined;
  return {
    preferredModelId: selected.logicalModelId,
    endpointId: selected.endpointId,
    actualModelName: selected.actualModelName,
    source: "local" as const,
    strict: true
  };
}

export async function selectTaskModel(pool: ModelPoolState, refresh: () => Promise<void>, choice: TaskModelChoice, hasImages: boolean) {
  // Manual, already-known local/BYOK endpoints never use the official
  // directory for routing. Auto, missing, pending and cloud choices still
  // refresh first, preserving availability, capability and pricing checks.
  const known = choice.mode === "manual" && !choice.modelId.startsWith("ep-cloud-")
    ? getTaskModels(pool).find((option) => option.id === choice.modelId && option.enabled && option.source !== "official")
    : undefined;
  if (!known) await refresh();
  const options = known ? [known] : getTaskModels(pool);
  const autoOfficial = options.filter((m) => m.source === "official" && m.available && m.priceTier !== "premium"
    && (!hasImages || m.capabilities.includes("vision")))
    .sort((a, b) => (a.pricing?.input_per_1k ?? 0) + (a.pricing?.output_per_1k ?? 0)
      - (b.pricing?.input_per_1k ?? 0) - (b.pricing?.output_per_1k ?? 0));
  const autoProvider = options.filter((m) => m.providerId && m.available
    && (!hasImages || m.capabilities.includes("vision")));
  const selected = choice.mode === "manual"
    ? options.find((m) => m.id === choice.modelId)
    // 已配置官方通道时保持官方优先；无可用官方通道才使用健康的第三方 Provider。
    : autoOfficial[0] ?? autoProvider[0];
  if (!selected) {
    throw new Error(choice.mode === "auto"
      ? `Auto 当前没有可用的${hasImages ? "视觉" : ""}模型（官方或已启用 Provider），请手动选择一个模型`
      : "所选模型已下架或被删除，请重新选择");
  }
  if (!selected.available) throw new Error(selected.unavailableReason ?? "所选模型不可用");
  if (hasImages && !selected.capabilities.includes("vision")) throw new Error("所选模型无法读取图片，请改选支持视觉的模型");
  return {
    endpointId: selected.id,
    logicalModelId: selected.logicalModelId,
    preferredModelId: selected.logicalModelId,
    // 手动选择保持锁定；Auto 允许在所选通道故障后沿既有 fallback 降级。
    strict: choice.mode === "manual",
    actualModelName: selected.actualModelName,
    displayName: selected.displayName,
    source: selected.source
  };
}
