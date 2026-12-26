import { isPlatformRoute, type ModelCapability, type ReasoningEffort, type TaskModelOption } from "@myagent/protocol-sdk";
import { providerRegistry } from "../../model-provider-runtime/global.js";
import { isProviderModelId } from "../../model-provider-runtime/protocol.js";
import type { ProviderTaskModel } from "../../model-provider-runtime/registry.js";
import { endpointEfforts } from "../reasoning-effort.js";
import { type ProviderEndpoint, type ProviderRouteEndpoint, type CandidateEndpoint, isProviderRoute } from "./types.js";
import type { ModelPoolState } from "./state.js";
import { taskModelSource } from "./model-options.js";

export function providerCandidates(): ProviderRouteEndpoint[] {
  return providerRegistry.routableModels().map((providerModel) => ({
    endpointId: providerModel.logicalModelId,
    logicalModelId: providerModel.logicalModelId,
    providerModel,
    enabled: true as const,
    circuitOpenUntil: 0 as const,
    consecutiveFailures: 0 as const
  }));
}

export function providerMatchesTier(model: ProviderTaskModel, tier?: ModelCapability): boolean {
  return !tier || model.capabilities.includes(tier);
}

export function resolveCandidateEndpoints(pool: ModelPoolState, options: {
  endpointId?: string;
  actualModelName?: string;
  source?: TaskModelOption["source"];
  tier?: ModelCapability;
  preferredModelId?: string;
  logicalModelId?: string;
  /** 锁定模式：只用用户所选逻辑模型，故障不降级 */
  strict?: boolean;
  /** 带工具/视觉等约束时，Provider 也必须声明对应能力。 */
  requiredCapability?: ModelCapability;
}): CandidateEndpoint[] {
  // Platform usage is opt-in. Never use it as fallback, or redirect its prompts to another service.
  const platformId = options.preferredModelId ?? options.logicalModelId;
  if (options.source === "platform" || isPlatformRoute(options.endpointId) || isPlatformRoute(platformId)) {
    return pool.endpoints.filter(ep => ep.platformFetch && ep.enabled && ep.circuitOpenUntil <= Date.now()
      && (options.endpointId ? ep.endpointId === options.endpointId : ep.logicalModelId === platformId)
      && (!platformId || ep.logicalModelId === platformId)
      && (!options.actualModelName || ep.actualModelName === options.actualModelName)
      && (!options.source || options.source === "platform")
      && (!options.requiredCapability || pool.logicalModels.get(ep.logicalModelId)?.capabilities.includes(options.requiredCapability)));
  }
  const now = Date.now();
  const providerRoutes = providerCandidates()
    .filter((ep) => providerMatchesTier(ep.providerModel, options.requiredCapability));
  const explicitLogicalId = options.preferredModelId ?? options.logicalModelId;
  if (options.endpointId) {
    const builtIn = pool.endpoints.filter((ep) => ep.endpointId === options.endpointId && ep.enabled
      && (ep.circuitOpenUntil <= now || (options.strict && ep.providerType === "local-cli"))
      && (!options.actualModelName || ep.actualModelName === options.actualModelName)
      && (!options.source || taskModelSource(ep) === options.source));
    const provider = providerRoutes.filter((ep) => ep.endpointId === options.endpointId
      || (explicitLogicalId !== undefined && ep.logicalModelId === explicitLogicalId))
      // actualModelName/source 描述的是首选物理通道；Auto 降级到其他来源时不能继承。
      .filter((ep) => !options.strict || !options.actualModelName || ep.providerModel.actualModelName === options.actualModelName)
      .filter((ep) => !options.strict || !options.source || taskModelSource(ep) === options.source);
    if (options.strict) return [...builtIn, ...provider];
    // Auto/非锁定选择：首选通道失败后允许逻辑模型 fallback 与健康 Provider 接力。
    const preferredIds = [
      explicitLogicalId,
      ...builtIn.map((ep) => ep.logicalModelId),
      ...provider.map((ep) => ep.logicalModelId)
    ].filter((id): id is string => Boolean(id));
    const expanded = new Set<string>();
    for (const id of preferredIds) {
      expanded.add(id);
      pool.logicalModels.get(id)?.fallbackIds.forEach((fallback) => expanded.add(fallback));
    }
    const fallbackBuiltIn = pool.endpoints.filter((ep) => ep.enabled && ep.circuitOpenUntil <= now
      && !ep.platformFetch && expanded.has(ep.logicalModelId)
      && !builtIn.some((selected) => selected.endpointId === ep.endpointId))
      .sort((a, b) => b.weight - a.weight);
    const orderedBuiltIn = [...builtIn, ...fallbackBuiltIn];
    if (orderedBuiltIn.length > 0 || provider.length > 0) {
      return [...orderedBuiltIn, ...providerRoutes.filter((ep) => !provider.some((p) => p.endpointId === ep.endpointId))];
    }
    return [];
  }
  const requestedProviderId = [options.preferredModelId, options.logicalModelId]
    .find((id): id is string => Boolean(id && isProviderModelId(id)));
  if (requestedProviderId) {
    const preferred = providerRoutes.filter((ep) => ep.logicalModelId === requestedProviderId);
    if (options.strict) return preferred;
    // 非锁定任务先尝试所选 Provider；失败后继续使用内置模型与 fallback。
    return [...preferred, ...resolveBuiltInCandidates(pool, options, now)];
  }
  const builtIn = resolveBuiltInCandidates(pool, options, now);
  if (options.strict && options.preferredModelId) return builtIn;
  if (options.preferredModelId) {
    // 已识别的内置首选模型保持原顺序；Provider 只作为其后的独立降级候选。
    return [...builtIn, ...providerRoutes];
  }
  // 未显式选择模型的后台任务维持官方/内置优先，第三方仅补充容量。
  return [...builtIn, ...providerRoutes];
}

export function resolveBuiltInCandidates(pool: ModelPoolState, options: {
  tier?: ModelCapability;
  preferredModelId?: string;
  strict?: boolean;
}, now: number): ProviderEndpoint[] {
  const candidateLogicalIds: string[] = [];
  const pushUnique = (id: string) => {
    if (!candidateLogicalIds.includes(id)) candidateLogicalIds.push(id);
  };

  if (options.strict && options.preferredModelId) {
    pushUnique(options.preferredModelId);
  } else {
    if (options.preferredModelId && pool.logicalModels.has(options.preferredModelId)) {
      pushUnique(options.preferredModelId);
    }

    const isHealthyUserSupplied = (id: string) =>
      pool.endpoints.some(
        (e) =>
          e.enabled &&
          e.logicalModelId === id &&
          e.circuitOpenUntil <= now &&
          (!e.official || e.providerType === "local-cli" || Boolean(e.extraConfig?.localAppKind))
      );

    const nonCloudModels = Array.from(pool.logicalModels.values())
      .filter((m) => !pool.cloudModels.has(m.id))
      .sort((a, b) => Number(isHealthyUserSupplied(b.id)) - Number(isHealthyUserSupplied(a.id)));

    if (options.tier) {
      for (const m of nonCloudModels) {
        if (m.capabilities.includes(options.tier)) pushUnique(m.id);
      }
    }
    // 非视觉场景下，优先让用户自行接入的本机 CLI / BYOK 模型兜底，避免无故命中未配置模型或云端余额不足
    if (options.tier !== "vision") {
      for (const m of nonCloudModels) {
        if (isHealthyUserSupplied(m.id)) pushUnique(m.id);
      }
    }

    // 其次纳入健康官方云模型（按非高价档与低成本优先），确保仅登录云账号的用户也能自动路由
    const cloudEntries = Array.from(pool.cloudModels.entries())
      .filter(([id]) => options.tier !== "vision" || Boolean(pool.logicalModels.get(id)?.capabilities.includes("vision")))
      .sort(([, a], [, b]) => {
        const rankA = a.price_tier === "premium" ? 1 : 0;
        const rankB = b.price_tier === "premium" ? 1 : 0;
        if (rankA !== rankB) return rankA - rankB;
        const costA = (a.pricing?.input_per_1k ?? 0) + (a.pricing?.output_per_1k ?? 0);
        const costB = (b.pricing?.input_per_1k ?? 0) + (b.pricing?.output_per_1k ?? 0);
        return costA - costB;
      });
    for (const [id] of cloudEntries) {
      if (!options.tier || pool.logicalModels.get(id)?.capabilities.includes(options.tier)) {
        pushUnique(id);
      }
    }
    if (options.tier !== "vision") {
      for (const [id] of cloudEntries) pushUnique(id);
    }
  }

  const expandedIds = new Set<string>();
  for (const id of candidateLogicalIds) {
    expandedIds.add(id);
    if (!(options.strict && options.preferredModelId)) {
      const lm = pool.logicalModels.get(id);
      lm?.fallbackIds.forEach((fb) => expandedIds.add(fb));
    }
  }

  const result: ProviderEndpoint[] = [];
  pool.rrCounter = (pool.rrCounter + 1) % 10000;

  for (const lid of expandedIds) {
    const healthyEps = pool.endpoints
      .filter((e) => !e.platformFetch && e.enabled && e.logicalModelId === lid && e.circuitOpenUntil <= now)
      .sort((a, b) => b.weight - a.weight);
    if (healthyEps.length > 1) {
      const offset = pool.rrCounter % healthyEps.length;
      const rotated = [...healthyEps.slice(offset), ...healthyEps.slice(0, offset)];
      result.push(...rotated);
    } else {
      result.push(...healthyEps);
    }
  }
  return result;
}

/** Never silently ignore a saved effort after an endpoint is edited or replaced. */
export function forEffort(pool: ModelPoolState, candidates: CandidateEndpoint[], effort?: ReasoningEffort): CandidateEndpoint[] {
  if (!effort || effort === "default" || candidates.length === 0) return candidates;
  const supported = candidates.filter((ep) => !isProviderRoute(ep)
    && endpointEfforts(ep, pool.cloudModels.get(ep.logicalModelId)).includes(effort));
  if (!supported.length) throw new Error("当前模型通道不支持所选推理强度，请在 Bot 设置中切回默认或重新选择模型");
  return supported;
}
