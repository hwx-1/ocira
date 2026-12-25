import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { EndpointExtraConfigSchema, OfficialModelsConfigSchema, type EndpointExtraConfig, type ModelCapability } from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import { daemonConfig } from "../../config.js";
import type { ModelPoolState } from "./state.js";
import { registerLogicalModel, registerEndpoint } from "./catalog.js";

export function parseExtraConfig(raw: string | null): EndpointExtraConfig | undefined {
  if (!raw) return undefined;
  try {
    return EndpointExtraConfigSchema.parse(JSON.parse(raw));
  } catch {
    return undefined;
  }
}

export function bootstrapDefaultPool(pool: ModelPoolState) {
  // 用户自定义逻辑模型（持久化），可覆盖内置同名之外的任意 ID
  for (const row of daemonDb.listLogicalModels()) {
    try {
      const capabilities = JSON.parse(row.capabilities) as ModelCapability[];
      // 历史导入的本机 CLI / 本地服务模型可能缺少 "fast" 能力标签，导致 Bot 对话自动路由无法命中
      if (row.id.startsWith("local-") && row.id !== "local-ollama" && !capabilities.includes("fast")) {
        capabilities.push("fast");
      }
      registerLogicalModel(pool, {
        id: row.id,
        displayName: row.display_name,
        capabilities,
        contextWindow: row.context_window,
        fallbackIds: JSON.parse(row.fallback_ids),
        builtIn: false
      });
    } catch (err) {
      console.warn(`[ModelPool] 逻辑模型 ${row.id} 持久化数据损坏，已跳过: ${String(err)}`);
    }
  }

  if (process.env.ANTHROPIC_API_KEY) {
    registerLogicalModel(pool, {
      id: "claude-sonnet",
      displayName: "Claude Sonnet",
      capabilities: ["reasoning", "coding", "tool_use"],
      contextWindow: 200000,
      fallbackIds: [],
      builtIn: true,
      official: true,
      priceTier: "premium"
    });
    registerEndpoint(pool, {
      endpointId: "ep-env-anthropic",
      logicalModelId: "claude-sonnet",
      providerType: "anthropic",
      actualModelName: "claude-3-7-sonnet-20250219",
      apiKey: process.env.ANTHROPIC_API_KEY,
      weight: 10,
      enabled: true,
      circuitOpenUntil: 0,
      consecutiveFailures: 0,
      official: true
    });
  }

  if (process.env.DEEPSEEK_API_KEY) {
    registerLogicalModel(pool, {
      id: "deepseek-coder",
      displayName: "DeepSeek V3/Coder",
      capabilities: ["coding", "reasoning", "fast", "tool_use"],
      contextWindow: 128000,
      fallbackIds: [],
      builtIn: true,
      official: true,
      priceTier: "low"
    });
    registerEndpoint(pool, {
      endpointId: "ep-env-deepseek",
      logicalModelId: "deepseek-coder",
      providerType: "openai-compatible",
      baseUrl: "https://api.deepseek.com",
      actualModelName: "deepseek-chat",
      apiKey: process.env.DEEPSEEK_API_KEY,
      weight: 10,
      enabled: true,
      circuitOpenUntil: 0,
      consecutiveFailures: 0,
      official: true
    });
  }

  if (process.env.OPENAI_API_KEY) {
    registerLogicalModel(pool, {
      id: "gpt-4o",
      displayName: "OpenAI GPT-4o",
      capabilities: ["reasoning", "coding", "vision", "tool_use"],
      contextWindow: 128000,
      fallbackIds: [],
      builtIn: true,
      official: true,
      priceTier: "standard"
    });
    registerEndpoint(pool, {
      endpointId: "ep-env-openai",
      logicalModelId: "gpt-4o",
      providerType: "openai-compatible",
      baseUrl: process.env.OPENAI_BASE_URL || "https://api.openai.com/v1",
      actualModelName: "gpt-4o",
      apiKey: process.env.OPENAI_API_KEY,
      weight: 10,
      enabled: true,
      circuitOpenUntil: 0,
      consecutiveFailures: 0,
      official: true
    });
  }

  if (process.env.OLLAMA_BASE_URL) {
    registerLogicalModel(pool, {
      id: "local-ollama",
      displayName: "本地 Ollama",
      capabilities: ["fast", "coding", "reasoning"],
      contextWindow: 32000,
      fallbackIds: [],
      builtIn: true,
      official: true,
      priceTier: "free"
    });
    registerEndpoint(pool, {
      endpointId: "ep-local-ollama",
      logicalModelId: "local-ollama",
      providerType: "openai-compatible",
      baseUrl: process.env.OLLAMA_BASE_URL,
      actualModelName: process.env.OLLAMA_MODEL || "qwen2.5-coder:7b",
      apiKey: "ollama",
      weight: 5,
      enabled: true,
      circuitOpenUntil: 0,
      consecutiveFailures: 0,
      official: true
    });
  }

  const persisted = daemonDb.listPersistedEndpoints();
  for (const row of persisted) {
    registerEndpoint(pool, {
      endpointId: row.endpoint_id,
      logicalModelId: row.logical_model_id,
      providerType: row.provider_type,
      baseUrl: row.base_url || undefined,
      actualModelName: row.actual_model_name,
      apiKey: row.api_key,
      weight: row.weight,
      enabled: row.enabled === 1,
      circuitOpenUntil: 0,
      consecutiveFailures: 0,
      extraConfig: parseExtraConfig(row.extra_config)
    });
  }

  loadOfficialChannels(pool);
}

/**
 * 官方通道供给（两步走第一步）：运维方在 Daemon 侧配置 official-models.json 一次，
 * 所有接入的 Web/CLI/移动端开箱即用。通道标记 official，用户不可删除仅可禁用。
 * 商业模式（第二步）：channels 指向 official-cloud 云网关，平台厂商 Key 不落本地。
 */
export function loadOfficialChannels(pool: ModelPoolState) {
  // 默认读引擎主目录（~/.myagent/official-models.json），兼容旧的「当前工作目录」放法
  const explicit = process.env.OFFICIAL_MODELS_CONFIG;
  const candidates = explicit
    ? [explicit]
    : [path.join(daemonConfig.homeDir, "official-models.json"), "./official-models.json"];
  const configPath = candidates.find((candidate) => existsSync(candidate));
  if (!configPath) return;

  try {
    const parsed = OfficialModelsConfigSchema.parse(JSON.parse(readFileSync(configPath, "utf-8")));
    parsed.channels.forEach((ch, idx) => {
      if (!pool.logicalModels.has(ch.logicalModelId)) {
        console.warn(`[ModelPool] 官方通道 #${idx} 引用了不存在的逻辑模型 "${ch.logicalModelId}"，已跳过`);
        return;
      }
      registerEndpoint(pool, {
        endpointId: ch.endpointId?.trim() || `ep-official-${idx}`,
        logicalModelId: ch.logicalModelId,
        providerType: ch.providerType,
        baseUrl: ch.baseUrl?.trim() || undefined,
        actualModelName: ch.actualModelName.trim(),
        apiKey: ch.apiKey.trim(),
        weight: ch.weight,
        enabled: true,
        circuitOpenUntil: 0,
        consecutiveFailures: 0,
        extraConfig: ch.extraConfig,
        official: true
      });
    });
    console.log(`[ModelPool] 已加载官方供给通道 ${parsed.channels.length} 条 (${configPath})`);
  } catch (err) {
    console.warn(`[ModelPool] 官方通道配置 ${configPath} 解析失败，已忽略: ${String(err)}`);
  }
}
