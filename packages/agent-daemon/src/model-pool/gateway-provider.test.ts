import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const state = vi.hoisted(() => {
  const providerModel = {
    id: "provider:cC51c3RvbWVyLm1vZGVs",
    logicalModelId: "provider:cC51c3RvbWVyLm1vZGVs",
    displayName: "Customer Provider",
    source: "byok" as const,
    actualModelName: "customer-model",
    capabilities: ["tool_use", "coding", "reasoning"],
    enabled: true,
    available: true,
    providerId: "plugin-provider"
  };
  return {
    providerModel,
    taskModels: vi.fn(() => [providerModel]),
    routable: vi.fn(() => [providerModel]),
    generate: vi.fn(),
    recordSuccess: vi.fn(),
    recordFailure: vi.fn(),
    recordUsage: vi.fn(),
    generateText: vi.fn(),
  streamText: vi.fn()
  };
});

vi.mock("ai", () => ({
  generateText: state.generateText,
  generateObject: vi.fn(),
  streamText: vi.fn(() => {
    const error = new Error("mock upstream unavailable");
    return {
      fullStream: (async function* () {
        yield { type: "error", error };
      })(),
      textStream: (async function* () {
        throw error;
      })()
    };
  })
}));

vi.mock("../db/sqlite.js", () => ({
  daemonDb: {
    listLogicalModels: () => [],
    listPersistedEndpoints: () => [],
    getUsageStats: () => ({ totalCalls: 0, totalInputTokens: 0, totalOutputTokens: 0, perEndpoint: new Map() }),
    recordUsage: state.recordUsage
  }
}));
vi.mock("../model-provider-runtime/global.js", () => ({
  providerRegistry: {
    taskModels: state.taskModels,
    routableModels: state.routable,
    generate: state.generate,
    recordSuccess: state.recordSuccess,
    recordFailure: state.recordFailure
  }
}));
vi.mock("../system/settings.js", () => ({
  engineSettings: { get: () => ({ models: { hiddenIds: [] } }) }
}));
vi.mock("../system/cloud-session.js", () => ({
  cloudSession: { getCloudUrl: () => "", getAccessToken: async () => undefined }
}));

import { ModelPoolGateway } from "./gateway.js";

const providerId = state.providerModel.logicalModelId;

function textStream(gateway: ModelPoolGateway, options: Record<string, unknown> = {}) {
  return gateway.streamWithFallback({
    traceId: "trace-1",
    expertId: "expert-1",
    system: "system",
    prompt: "hello",
    endpointId: providerId,
    actualModelName: "customer-model",
    source: "byok",
    preferredModelId: providerId,
    logicalModelId: providerId,
    strict: true,
    ...options
  });
}

async function collect(stream: { fullStream: AsyncIterable<{ type: string; textDelta?: string; error?: unknown }> }) {
  let text = "";
  let error: unknown;
  for await (const part of stream.fullStream) {
    if (part.type === "text-delta") text += part.textDelta;
    if (part.type === "error") error = part.error;
  }
  return { text, error };
}

describe("模型池：第三方 Provider 路由", () => {
  beforeEach(() => {
    state.routable.mockReset();
    state.routable.mockImplementation(() => [state.providerModel]);
    state.generate.mockReset();
    state.recordSuccess.mockReset();
    state.recordFailure.mockReset();
    state.recordUsage.mockReset();
    state.generateText.mockReset();
    state.generateText.mockRejectedValue(new Error("mock upstream unavailable"));
    state.streamText.mockReset();
    state.streamText.mockImplementation(() => {
      const error = new Error("mock upstream unavailable");
      return {
        fullStream: (async function* () { yield { type: "error", error }; })(),
        textStream: (async function* () { throw error; })()
      };
    });
  });

  it("手动选择的 Provider 经统一 fullStream 输出，并以 provider 逻辑 ID 记录非云用量", async () => {
    state.generate.mockImplementation(async (_id, params, onEvent) => {
      onEvent?.({ type: "text-delta", text: "provider-ok" });
      return { providerId: "plugin-provider", usage: { inputTokens: 4, outputTokens: 6 } };
    });
    const gateway = new ModelPoolGateway();
    const onRoute = vi.fn();
    const stream = textStream(gateway, { onRoute });
    const result = await collect(stream);

    expect(result).toMatchObject({ text: "provider-ok", error: undefined });
    expect(onRoute).toHaveBeenCalledWith({ endpointId: providerId, logicalModelId: providerId });
    expect(state.generate).toHaveBeenCalledWith(providerId, expect.objectContaining({
      messages: [{ role: "user", content: "hello" }],
      signal: undefined
    }), expect.any(Function));
    expect(state.recordUsage).toHaveBeenCalledWith(expect.objectContaining({
      traceId: "trace-1",
      endpointId: providerId,
      logicalModelId: providerId,
      inputTokens: 4,
      outputTokens: 6,
      isSuccess: true
    }));
    const usage = await stream.usage;
    expect(usage).toMatchObject({ promptTokens: 4, completionTokens: 6, totalTokens: 10 });
  });

  it("strict 手动选择在 Provider 不健康时直接无候选，不降级到其他模型", async () => {
    state.routable.mockReturnValue([]);
    const gateway = new ModelPoolGateway();
    expect(() => textStream(gateway)).toThrow(/无可用|不可用|锁定/);
    expect(state.generate).not.toHaveBeenCalled();
  });

  it("非锁定 Provider 失败后继续尝试内置 fallback，而不是把失败当成功", async () => {
    state.generate.mockRejectedValueOnce(new Error("provider crashed"));
    const gateway = new ModelPoolGateway();
    gateway.registerEndpoint({
      endpointId: "ep-fallback",
      logicalModelId: "fallback-model",
      providerType: "openai-compatible",
      actualModelName: "fallback",
      apiKey: "test-key",
      weight: 1,
      enabled: true,
      circuitOpenUntil: 0,
      consecutiveFailures: 0
    });
    gateway.registerLogicalModel({
      id: "fallback-model",
      displayName: "Fallback",
      capabilities: ["reasoning", "coding"],
      contextWindow: 128_000,
      fallbackIds: []
    });
    const stream = textStream(gateway, {
      endpointId: undefined,
      actualModelName: undefined,
      strict: false,
      tier: "reasoning",
      preferredModelId: providerId
    });
    // 不真正请求厂商 SDK：候选顺序由首个 Provider 失败后的错误信息间接验证。
    const result = await collect(stream);
    expect(result.error).toBeInstanceOf(Error);
    expect(String(result.error)).not.toContain("provider crashed");
  });

  it("Auto 在没有官方模型时才选择 Provider，手动模型快照保留 providerId", async () => {
    const gateway = new ModelPoolGateway();
    const selected = await gateway.selectTaskModel({ mode: "auto" }, false);
    expect(selected).toMatchObject({ endpointId: providerId, strict: false, source: "byok" });
    const snapshot = gateway.getSnapshot();
    expect(snapshot.taskModels?.find((model) => model.id === providerId)).toMatchObject({
      providerId: "plugin-provider",
      source: "byok",
      available: true
    });
  });

  it("Auto 首选内置通道失败后，未锁定流式任务可降级到健康 Provider", async () => {
    state.generate.mockImplementation(async (_id, _params, onEvent) => {
      onEvent?.({ type: "text-delta", text: "provider-after-fallback" });
      return { providerId: "plugin-provider" };
    });
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({
      id: "official-auto",
      displayName: "Official Auto",
      capabilities: ["reasoning", "coding"],
      contextWindow: 128_000,
      fallbackIds: []
    });
    gateway.registerEndpoint({
      endpointId: "ep-official-auto",
      logicalModelId: "official-auto",
      providerType: "official-cloud",
      baseUrl: "https://cloud.invalid/v1/ai",
      actualModelName: "official",
      apiKey: "test-key",
      weight: 10,
      enabled: true,
      circuitOpenUntil: 0,
      consecutiveFailures: 0,
      official: true
    });
    const onRoute = vi.fn();
    const stream = gateway.streamWithFallback({
      traceId: "trace-auto",
      expertId: "expert-auto",
      system: "system",
      prompt: "hello",
      endpointId: "ep-official-auto",
      actualModelName: "official",
      source: "official",
      preferredModelId: "official-auto",
      logicalModelId: "official-auto",
      strict: false,
      onRoute
    });
    const result = await collect(stream);
    expect(result.error).toBeUndefined();
    expect(result.text).toBe("provider-after-fallback");
    expect(onRoute).toHaveBeenLastCalledWith({ endpointId: providerId, logicalModelId: providerId });
  });

  it("结构化规划可使用 Provider，并校验其 JSON 输出", async () => {
    state.generate.mockImplementation(async (_id, _params, onEvent) => {
      onEvent?.({ type: "text-delta", text: "{\"ok\":true}" });
      return { providerId: "plugin-provider" };
    });
    const gateway = new ModelPoolGateway();
    const result = await gateway.generateStructuredWithFallback({
      traceId: "trace-plan",
      expertId: "planner",
      endpointId: providerId,
      actualModelName: "customer-model",
      source: "byok",
      preferredModelId: providerId,
      strict: true,
      schema: z.object({ ok: z.boolean() }),
      system: "system",
      prompt: "plan"
    });
    expect(result).toEqual({ object: { ok: true }, usedEndpoint: providerId });
  });

  it("未配置 OLLAMA_BASE_URL 时不注册 ep-local-ollama，避免触发幽灵 ECONNREFUSED 且不在选择器中显示", () => {
    const prev = process.env.OLLAMA_BASE_URL;
    delete process.env.OLLAMA_BASE_URL;
    try {
      const gateway = new ModelPoolGateway();
      const snapshot = gateway.getSnapshot();
      const ollamaEp = snapshot.endpoints.find((e) => e.endpointId === "ep-local-ollama");
      expect(ollamaEp).toBeUndefined();
      expect((snapshot.taskModels ?? []).some((m) => m.id.startsWith("pending:"))).toBe(false);
    } finally {
      if (prev !== undefined) process.env.OLLAMA_BASE_URL = prev;
    }
  });

  it("非锁定流式请求在候选 0 与候选 1 均产出 error part 时继续降级到候选 2", async () => {
    state.generate.mockImplementation(async (_id, _params, onEvent) => {
      onEvent?.({ type: "text-delta", text: "third-candidate-ok" });
      return { providerId: "plugin-provider" };
    });
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({
      id: "primary-fail",
      displayName: "Primary Fail",
      capabilities: ["fast", "coding"],
      contextWindow: 128_000,
      fallbackIds: ["secondary-fail"]
    });
    gateway.registerLogicalModel({
      id: "secondary-fail",
      displayName: "Secondary Fail",
      capabilities: ["fast", "coding"],
      contextWindow: 128_000,
      fallbackIds: []
    });
    gateway.registerEndpoint({
      endpointId: "ep-primary-fail",
      logicalModelId: "primary-fail",
      providerType: "openai-compatible",
      actualModelName: "m1",
      apiKey: "k1",
      weight: 10,
      enabled: true,
      circuitOpenUntil: 0,
      consecutiveFailures: 0
    });
    gateway.registerEndpoint({
      endpointId: "ep-secondary-fail",
      logicalModelId: "secondary-fail",
      providerType: "openai-compatible",
      actualModelName: "m2",
      apiKey: "k2",
      weight: 10,
      enabled: true,
      circuitOpenUntil: 0,
      consecutiveFailures: 0
    });
    const stream = gateway.streamWithFallback({
      traceId: "trace-3hop",
      expertId: "bot-chat",
      tier: "fast",
      preferredModelId: "primary-fail",
      strict: false,
      system: "system",
      prompt: "hi"
    });
    const result = await collect(stream);
    expect(result.error).toBeUndefined();
    expect(result.text).toBe("third-candidate-ok");
  });
});
