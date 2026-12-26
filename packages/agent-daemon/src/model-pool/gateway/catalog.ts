import { randomUUID } from "node:crypto";
import {
  CreateEndpointInputSchema,
  isPlatformRoute,
  CreateLogicalModelInputSchema,
  type EndpointStatusView,
  type LogicalModel,
  type ModelPoolSnapshot
} from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import type { ProviderEndpoint } from "./types.js";
import type { ModelPoolState } from "./state.js";
import { getTaskModels } from "./model-options.js";

export function maskApiKey(key: string): string {
  if (!key || key === "ollama") return "local-no-key";
  if (key.length <= 8) return "****";
  return `${key.slice(0, 4)}••••${key.slice(-4)}`;
}

export function registerLogicalModel(pool: ModelPoolState, model: LogicalModel) {
  pool.logicalModels.set(model.id, model);
}

/** 用户在线新建逻辑模型：zod 强校验 + SQLite 持久化，重启不丢 */
export function createLogicalModel(pool: ModelPoolState, rawInput: unknown): ModelPoolSnapshot {
  const parsed = CreateLogicalModelInputSchema.parse(rawInput);
  if (isPlatformRoute(parsed.id)) throw new Error("该 ID 为平台账号保留");
  if (pool.logicalModels.has(parsed.id)) {
    throw new Error(`逻辑模型 ID "${parsed.id}" 已存在，请换一个 ID`);
  }
  for (const fb of parsed.fallbackIds) {
    if (fb !== parsed.id && !pool.logicalModels.has(fb)) {
      throw new Error(`降级链引用了不存在的逻辑模型 "${fb}"`);
    }
  }

  const model: LogicalModel = { ...parsed, builtIn: false };
  daemonDb.upsertLogicalModel({
    id: model.id,
    display_name: model.displayName,
    capabilities: JSON.stringify(model.capabilities),
    context_window: model.contextWindow,
    fallback_ids: JSON.stringify(model.fallbackIds)
  });
  registerLogicalModel(pool, model);
  return getSnapshot(pool);
}

/** 删除自定义逻辑模型：内置模型与仍挂有通道的模型禁止删除，防止降级链悬空 */
export function deleteLogicalModel(pool: ModelPoolState, logicalModelId: string): ModelPoolSnapshot {
  const model = pool.logicalModels.get(logicalModelId);
  if (!model) throw new Error(`逻辑模型 "${logicalModelId}" 不存在`);
  if (model.builtIn) throw new Error("内置逻辑模型不可删除，可禁用其下全部通道");
  if (pool.endpoints.some((e) => e.logicalModelId === logicalModelId)) {
    throw new Error("该逻辑模型下仍挂有 API 通道，请先删除或迁移通道");
  }

  pool.logicalModels.delete(logicalModelId);
  daemonDb.deleteLogicalModel(logicalModelId);
  return getSnapshot(pool);
}

export function registerEndpoint(pool: ModelPoolState, ep: ProviderEndpoint) {
  const idx = pool.endpoints.findIndex((e) => e.endpointId === ep.endpointId);
  if (idx >= 0) {
    pool.endpoints[idx] = ep;
  } else {
    pool.endpoints.push(ep);
  }
}

export function addAndPersistEndpoint(pool: ModelPoolState, rawInput: unknown) {
  const parsed = CreateEndpointInputSchema.parse(rawInput);
  if (!pool.logicalModels.has(parsed.logicalModelId)) {
    throw new Error(`逻辑模型 "${parsed.logicalModelId}" 不存在，请先在模型目录中新建`);
  }
  const endpointId = parsed.endpointId?.trim() || `ep-${randomUUID().slice(0, 8)}`;
  if (isPlatformRoute(parsed.logicalModelId) || isPlatformRoute(endpointId)) {
    throw new Error("请在平台账号中管理模型");
  }
  if (pool.cloudModels.has(parsed.logicalModelId) || pool.endpoints.some((ep) => ep.endpointId === endpointId && pool.cloudModels.has(ep.logicalModelId))) {
    throw new Error("官方云模型由云网关管理，请为自带 Key 选择独立的模型");
  }

  const ep: ProviderEndpoint = {
    endpointId,
    logicalModelId: parsed.logicalModelId,
    providerType: parsed.providerType,
    baseUrl: parsed.baseUrl?.trim() || undefined,
    actualModelName: parsed.actualModelName.trim(),
    apiKey: parsed.apiKey.trim(),
    weight: parsed.weight,
    enabled: true,
    circuitOpenUntil: 0,
    consecutiveFailures: 0,
    extraConfig: parsed.extraConfig
  };

  daemonDb.upsertEndpoint({
    endpoint_id: ep.endpointId,
    logical_model_id: ep.logicalModelId,
    provider_type: ep.providerType,
    base_url: ep.baseUrl ?? null,
    actual_model_name: ep.actualModelName,
    api_key: ep.apiKey,
    weight: ep.weight,
    enabled: 1,
    extra_config: ep.extraConfig ? JSON.stringify(ep.extraConfig) : null
  });

  registerEndpoint(pool, ep);
  return getSnapshot(pool);
}

export function toggleEndpoint(pool: ModelPoolState, endpointId: string, enabled: boolean) {
  const target = pool.endpoints.find((e) => e.endpointId === endpointId);
  if (target) {
    if (target.platformFetch) throw new Error("请在平台账号中管理模型");
    if (pool.cloudModels.has(target.logicalModelId)) throw new Error("官方云模型由云网关管理");
    target.enabled = enabled;
    if (enabled) {
      target.circuitOpenUntil = 0;
      target.consecutiveFailures = 0;
    }
    daemonDb.setEndpointEnabled(endpointId, enabled);
  }
  return getSnapshot(pool);
}

export function deleteEndpoint(pool: ModelPoolState, endpointId: string) {
  const target = pool.endpoints.find((e) => e.endpointId === endpointId);
  if (target?.platformFetch) throw new Error("请在平台账号中管理模型");
  if (target?.official) {
    throw new Error("官方内置通道不可删除（由运营方配置供给），如不需要可将其禁用");
  }
  pool.endpoints = pool.endpoints.filter((e) => e.endpointId !== endpointId);
  daemonDb.deleteEndpoint(endpointId);
  // 个人独立添加的模型（personal-*）在删除其最后一条通道时一并移除逻辑模型，避免残留孤立的待激活条目
  if (target && target.logicalModelId.startsWith("personal-")) {
    const model = pool.logicalModels.get(target.logicalModelId);
    const stillHasEndpoint = pool.endpoints.some((e) => e.logicalModelId === target.logicalModelId);
    if (model && !model.builtIn && !model.official && !stillHasEndpoint) {
      pool.logicalModels.delete(target.logicalModelId);
      daemonDb.deleteLogicalModel?.(target.logicalModelId);
    }
  }
  return getSnapshot(pool);
}

export function getSnapshot(pool: ModelPoolState): ModelPoolSnapshot {
  const now = Date.now();
  const stats = daemonDb.getUsageStats();

  const endpointViews: EndpointStatusView[] = pool.endpoints.map((ep) => {
    const isCircuitOpen = ep.circuitOpenUntil > now;
    const epStat = stats.perEndpoint.get(ep.endpointId);
    return {
      endpointId: ep.endpointId,
      logicalModelId: ep.logicalModelId,
      providerType: ep.providerType,
      baseUrl: ep.baseUrl,
      actualModelName: ep.actualModelName,
      maskedKey: ep.platformFetch ? (ep.providerType === "anthropic" ? "Lark" : "API Key") :
        pool.cloudModels.has(ep.logicalModelId)
          ? "平台设备凭证"
          : ep.providerType === "local-cli"
          ? "本机 CLI · 复用登录态"
          : ep.providerType === "official-cloud"
            ? "云账号会话 · 动态注入"
            : ep.providerType === "bedrock"
              ? maskApiKey(ep.extraConfig?.bedrockAccessKeyId || "")
              : maskApiKey(ep.apiKey),
      weight: ep.weight,
      enabled: ep.enabled,
      official: ep.official || undefined,
      status: isCircuitOpen ? "circuit_open" : ep.consecutiveFailures > 0 ? "degraded" : "healthy",
      consecutiveFailures: ep.consecutiveFailures,
      circuitOpenRemainingSec: isCircuitOpen ? Math.ceil((ep.circuitOpenUntil - now) / 1000) : 0,
      totalCalls: epStat?.calls ?? 0,
      avgLatencyMs: Math.round(epStat?.avgLatency ?? 0),
      platformAccountId: ep.platformAccountId,
      platformLabel: ep.platformName
    };
  });

  return {
    logicalModels: Array.from(pool.logicalModels.values()),
    endpoints: endpointViews,
    taskModels: getTaskModels(pool),
    usageSummary: {
      totalCalls: stats.totalCalls,
      totalInputTokens: stats.totalInputTokens,
      totalOutputTokens: stats.totalOutputTokens
    }
  };
}
