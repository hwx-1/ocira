import { randomUUID } from "node:crypto";
import { generateObject, generateText, streamText } from "ai";
import { z } from "zod";
import { handoffWindow } from "../../context/handoff-budget.js";
import {
  AddPersonalModelInputSchema,
  UpdatePersonalModelInputSchema,
  type LogicalModel,
  type ModelCapability,
  type ModelPoolSnapshot
} from "@myagent/protocol-sdk";
import { daemonDb } from "../../db/sqlite.js";
import type { ProviderEndpoint } from "./types.js";
import type { ModelPoolState } from "./state.js";
import { personalWindow, personalConfig } from "./model-options.js";
import { registerLogicalModel, registerEndpoint, getSnapshot } from "./catalog.js";
import { createLanguageModel } from "./language-model.js";

export function personalUrl(baseUrl: string): string {
  const url = new URL(baseUrl);
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error("请输入 HTTP(S) 基础地址，凭证请填写在 API Key 字段");
  }
  return baseUrl.replace(/\/+$/, "");
}

export async function verifyPersonal(pool: ModelPoolState, ep: ProviderEndpoint, testConnection: boolean, testVision: boolean) {
  const model = createLanguageModel(pool, ep);
  const abortSignal = AbortSignal.timeout(35_000);
  if (testConnection) {
    try {
      await generateObject({
        model, schema: z.object({ ready: z.literal(true) }), temperature: 0.1,
        prompt: "Return a JSON object with ready set to true.", maxRetries: 0, abortSignal
      });
    } catch {
      throw new Error("结构化规划测试失败，请检查接口地址、API Key 和模型 ID，或换一个支持结构化输出的模型");
    }
    try {
      const result = streamText({
        model, prompt: "Call verify_connection with ready set to true.",
        tools: { verify_connection: { parameters: z.object({ ready: z.literal(true) }) } },
        toolChoice: { type: "tool", toolName: "verify_connection" }, maxRetries: 0, abortSignal
      });
      let called = false;
      for await (const part of result.fullStream) {
        if (part.type === "error") throw part.error;
        if (part.type === "tool-call" && part.toolName === "verify_connection") called = true;
      }
      if (!called) throw new Error("缺少验证工具调用");
    } catch {
      throw new Error("流式工具调用测试失败，请选择支持 Agent 工具调用的模型");
    }
  }
  if (testVision) {
    try {
      await generateText({
        model, maxRetries: 0, abortSignal,
        messages: [{ role: "user", content: [
          { type: "text", text: "What color is this image? Reply with one word." },
          { type: "image", image: new Uint8Array(Buffer.from(
            "iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAAAAACPAi4CAAAAKUlEQVR4nO3MQREAAAwCIPuX1hD77SAA6VEEAoFAIBAIBAKBQCAQfA8Gpwvw4pr3blgAAAAASUVORK5CYII=", "base64"
          )), mimeType: "image/png" }
        ] }]
      });
    } catch {
      throw new Error("图片输入测试失败，请检查模型的视觉能力");
    }
  }
}

export function savePersonal(pool: ModelPoolState, logical: LogicalModel, ep: ProviderEndpoint): ModelPoolSnapshot {
  daemonDb.saveModelWithEndpoint({
    id: logical.id, display_name: logical.displayName, capabilities: JSON.stringify(logical.capabilities),
    context_window: logical.contextWindow, fallback_ids: JSON.stringify(logical.fallbackIds)
  }, {
    endpoint_id: ep.endpointId, logical_model_id: logical.id, provider_type: ep.providerType,
    base_url: ep.baseUrl ?? null, actual_model_name: ep.actualModelName, api_key: ep.apiKey,
    weight: ep.weight, enabled: ep.enabled ? 1 : 0, extra_config: ep.extraConfig ? JSON.stringify(ep.extraConfig) : null
  });
  registerLogicalModel(pool, logical);
  registerEndpoint(pool, ep);
  return getSnapshot(pool);
}

export async function addPersonalModel(pool: ModelPoolState, rawInput: unknown): Promise<ModelPoolSnapshot> {
  const input = AddPersonalModelInputSchema.parse(rawInput);
  const logicalId = `personal-${randomUUID()}`;
  const ep: ProviderEndpoint = {
    endpointId: `ep-${logicalId}`, logicalModelId: logicalId,
    providerType: input.providerType, baseUrl: personalUrl(input.baseUrl),
    actualModelName: input.actualModelName, apiKey: input.apiKey, enabled: true, weight: 10,
    extraConfig: { personalWindowDeclared: input.contextWindow !== undefined },
    consecutiveFailures: 0, circuitOpenUntil: 0
  };
  await verifyPersonal(pool, ep, true, input.vision);
  const capabilities: ModelCapability[] = ["coding", "reasoning", "tool_use", "structured_output"];
  if (input.vision) capabilities.push("vision");
  return savePersonal(pool, {
    id: logicalId, displayName: input.displayName, capabilities, fallbackIds: [], contextWindow: handoffWindow(input.contextWindow)
  }, ep);
}

export async function updatePersonalModel(pool: ModelPoolState, rawInput: unknown): Promise<ModelPoolSnapshot> {
  const input = UpdatePersonalModelInputSchema.parse(rawInput);
  const current = pool.endpoints.find((ep) => ep.endpointId === input.endpointId);
  const logical = current && pool.logicalModels.get(current.logicalModelId);
  if (!current || !logical || !personalConfig(pool, current, logical)) {
    throw new Error("仅可编辑在「我的模型」中添加的独立模型，请刷新后重试");
  }
  const baseUrl = personalUrl(input.baseUrl);
  const destinationChanged = baseUrl !== current.baseUrl || input.providerType !== current.providerType;
  if (destinationChanged && !input.apiKey) throw new Error("修改 API 地址或协议后，请重新输入 API Key");
  const connectionChanged = destinationChanged || input.actualModelName !== current.actualModelName || Boolean(input.apiKey);
  const testVision = input.vision && (connectionChanged || !logical.capabilities.includes("vision"));
  const changes = {
    providerType: input.providerType, baseUrl, actualModelName: input.actualModelName,
    apiKey: input.apiKey || current.apiKey
  };
  // 在副本上验证；改名和关闭识图不发请求。验证期间若有其他窗口编辑/删除，不覆盖新状态。
  if (connectionChanged || testVision) {
    await verifyPersonal(pool, { ...current, ...changes }, connectionChanged, testVision);
    if (!pool.endpoints.includes(current) || pool.logicalModels.get(logical.id) !== logical || !personalConfig(pool, current, logical)) {
      throw new Error("模型配置已变化，请刷新后重试");
    }
  }
  const capabilities = logical.capabilities.filter((cap): boolean => cap !== "vision");
  if (input.vision) capabilities.push("vision");
  const sameModel = !destinationChanged && current.actualModelName === input.actualModelName;
  const declared = input.contextWindow === undefined && sameModel
    ? personalWindow(current, logical) : input.contextWindow ?? undefined;
  return savePersonal(pool, { ...logical, displayName: input.displayName, capabilities, contextWindow: handoffWindow(declared) }, {
    ...current, ...changes,
    extraConfig: { ...current.extraConfig, personalWindowDeclared: declared !== undefined },
    ...(connectionChanged ? { consecutiveFailures: 0, circuitOpenUntil: 0 } : {})
  });
}
