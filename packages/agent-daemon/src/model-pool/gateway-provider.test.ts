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

vi.mock("ai", async (original) => ({
  ...await original<typeof import("ai")>(),
  generateText: state.generateText,
  generateObject: vi.fn(),
  streamText: (...args: unknown[]) => state.streamText(...args)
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
    getByLogicalModel: () => state.providerModel,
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
  cloudSession: { status: () => ({ linked: false, cloudUrl: "" }), getCloudUrl: () => "", getAccessToken: async () => undefined }
}));

import { ModelPoolGateway, sanitizeModelToolNames } from "./gateway.js";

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
      onEvent?.({ type: "finish", finishReason: "stop" });
      return { providerId: "plugin-provider", usage: { inputTokens: 4, outputTokens: 6 } };
    });
    const gateway = new ModelPoolGateway();
    const onRoute = vi.fn();
    const stream = textStream(gateway, { onRoute });
    const result = await collect(stream);

    expect(result).toMatchObject({ text: "provider-ok", error: undefined });
    expect(onRoute).toHaveBeenCalledWith({ endpointId: providerId, logicalModelId: providerId, toolEventsObservable: true });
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

  it("选定已知 BYOK/Provider 不等官方目录；未知/Auto/官方需刷新且不跳过视觉校验", async () => {
    const gateway = new ModelPoolGateway();
    const sync = vi.spyOn(gateway, "syncOfficialModels").mockResolvedValue();
    const manual = { mode: "manual" as const, modelId: providerId };
    await expect(gateway.selectTaskModel(manual, false)).resolves.toMatchObject({ strict: true, source: "byok" });
    await expect(gateway.selectTaskModel(manual, true)).rejects.toThrow("图片");
    gateway.registerLogicalModel({ id: "byok", displayName: "Test", capabilities: ["tool_use"], contextWindow: 10000, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "key", logicalModelId: "byok", providerType: "openai-compatible", actualModelName: "test",
      apiKey: "test", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    await expect(gateway.selectTaskModel({ ...manual, modelId: "key" }, false)).resolves.toMatchObject({ endpointId: "key" });
    expect(sync).not.toHaveBeenCalled();
    await gateway.selectTaskModel({ mode: "auto" }, false);
    await expect(gateway.selectTaskModel({ ...manual, modelId: "absent" }, false)).rejects.toThrow();
    await expect(gateway.selectTaskModel({ ...manual, modelId: "ep-cloud-test" }, false)).rejects.toThrow();
    expect(sync).toHaveBeenCalledTimes(3);
  });

  it("Provider 复用同群同 Bot 摘要，不把另一个 Bot 或群视为同一身份", async () => {
    const gateway = new ModelPoolGateway();
    state.routable.mockImplementation(() => [{ ...state.providerModel, contextWindow: 10000 }]);
    let count = 0;
    state.generate.mockImplementation(async (_id, params, onEvent) => {
      const isSummary = params.requestId.includes("-compact-");
      if (isSummary) count++;
      onEvent({ type: "text-delta", text: isSummary ? "摘要" : "正常结果" });
      onEvent({ type: "finish", finishReason: "stop" });
      return { providerId: "plugin-provider", usage: { inputTokens: 10, outputTokens: 5 } };
    });
    const request = (group: string, bot: string) => collect(textStream(gateway, {
      messages: Array.from({ length: 11 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "文".repeat(800) })),
      contextOwner: ["group", group, bot]
    }));
    await expect(request("g", "a")).resolves.toEqual({ text: "正常结果", error: undefined });
    expect(count).toBe(2);
    await request("g", "a");
    expect(count).toBe(2);
    expect((await request("g", "b")).error).toBeUndefined();
    await request("other", "a");
    expect(count).toBe(6);
    gateway.clearContextSummaries();
    await request("g", "a");
    expect(count).toBe(8);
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
      onEvent?.({ type: "finish", finishReason: "stop" });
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
    expect(onRoute).toHaveBeenLastCalledWith({ endpointId: providerId, logicalModelId: providerId, toolEventsObservable: true });
  });

  it("原生通道压缩已有历史并在任务模式逐工具步执行", async () => {
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({ id: "context-test", displayName: "Test", capabilities: ["coding", "tool_use"], contextWindow: 10000, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "context-ep", logicalModelId: "context-test", providerType: "openai-compatible", baseUrl: "https://example.invalid/v1", actualModelName: "test", apiKey: "test", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    state.generateText.mockResolvedValue({ text: "已分析代码，下一步修改文件", finishReason: "stop", usage: { promptTokens: 20, completionTokens: 10 } });
    state.streamText.mockImplementation((_options: unknown) => ({
      fullStream: (async function* () { yield { type: "text-delta", textDelta: "结果" }; yield { type: "finish", finishReason: "stop", usage: { promptTokens: 100, completionTokens: 10 } }; })(),
      usage: Promise.resolve({ promptTokens: 100, completionTokens: 10, totalTokens: 110 })
    }));
    const messages = [
      { role: "user" as const, content: "原始任务" }, { role: "assistant" as const, content: "历史".repeat(2000) },
      { role: "user" as const, content: "继续" }, { role: "assistant" as const, content: "步骤" },
      { role: "user" as const, content: "继续" }, { role: "assistant" as const, content: "步骤二" }, { role: "user" as const, content: "收尾" }
    ];
    const onContextCompacted = vi.fn();
    const result = await collect(gateway.streamWithFallback({ traceId: "t", expertId: "e", system: "sys", endpointId: "context-ep", logicalModelId: "context-test", preferredModelId: "context-test", strict: true, messages, contextManagedSteps: true, lastInputTokens: 8000, onContextCompacted }));
    expect(result).toMatchObject({ text: "结果", error: undefined });
    expect(state.generateText).toHaveBeenCalledTimes(1); expect(onContextCompacted).toHaveBeenCalledTimes(1);
    expect(messages.some((message) => String(message.content).includes("[上下文压缩记录 v1]"))).toBe(true);
    expect(state.streamText.mock.calls[0][0]).toMatchObject({ maxSteps: 1, messages });
  });

  it("Provider 工具调用及宿主结果按顺序进入统一事件流", async () => {
    let step = 0;
    state.generate.mockImplementation(async (_id, _params, onEvent) => {
      if (step++ === 0) onEvent({ type: "tool-call", id: "x", name: "demo", arguments: "{}" });
      else onEvent({ type: "text-delta", text: "完成" });
      onEvent({ type: "finish", finishReason: step === 1 ? "tool-calls" : "stop" });
      return { providerId: "plugin-provider" };
    });
    const gateway = new ModelPoolGateway();
    const stream = textStream(gateway, { tools: { demo: { parameters: z.object({}), execute: async () => ({ exitCode: 1 }) } } });
    const events = [];
    for await (const event of stream.fullStream) events.push(event);
    expect(events).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: "tool-call", toolCallId: "x", toolName: "demo" }),
      expect.objectContaining({ type: "tool-result", toolCallId: "x", toolName: "demo", result: { exitCode: 1 } })
    ]));
    expect(events.findIndex((event) => event.type === "tool-result")).toBeLessThan(events.findIndex((event) => event.type === "step-finish"));
  });

  it("结构化规划可使用 Provider，并校验其 JSON 输出", async () => {
    state.generate.mockImplementation(async (_id, _params, onEvent) => {
      onEvent?.({ type: "text-delta", text: "{\"ok\":true}" });
      onEvent?.({ type: "finish", finishReason: "stop" });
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

  it("工具名统一规范成 ASCII 安全名，冲突名加后缀不互相覆盖", () => {
    const readFile = { parameters: z.object({}), execute: async () => "a" };
    const groupTask = { parameters: z.object({}), execute: async () => "b" };
    const duplicate = { parameters: z.object({}), execute: async () => "c" };
    const tools = {
      "fs.readFile": readFile,
      "group.publishTask": groupTask,
      "mcp:source:tool": duplicate
    } as never;
    expect(Object.keys(sanitizeModelToolNames(tools) ?? {})).toEqual([
      "fs_readFile",
      "group_publishTask",
      "mcp_source_tool"
    ]);
    // 已安全的名字不重复改写，且原样返回同一引用（避免无意义的对象重建）
    const safe = { fs_readFile: readFile } as never;
    expect(sanitizeModelToolNames(safe)).toBe(safe);
    // a.b 与 a_b 规范化后冲突：后者加后缀，不能静默顶掉前者
    const collided = sanitizeModelToolNames({ "a.b": readFile, a_b: duplicate } as never) ?? {};
    expect(Object.keys(collided)).toEqual(["a_b", "a_b_2"]);
    expect(collided.a_b).toBe(readFile);
    expect(collided.a_b_2).toBe(duplicate);
  });

  it("发给上游 SDK 的工具名不再带点号，避免 Invalid 'tools[0].function.name'", async () => {
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({
      id: "toolname-model",
      displayName: "ToolName",
      capabilities: ["coding", "tool_use"],
      contextWindow: 20000,
      fallbackIds: []
    });
    gateway.registerEndpoint({
      endpointId: "toolname-ep",
      logicalModelId: "toolname-model",
      providerType: "openai-compatible",
      baseUrl: "https://example.invalid/v1",
      actualModelName: "t",
      apiKey: "k",
      weight: 1,
      enabled: true,
      circuitOpenUntil: 0,
      consecutiveFailures: 0
    });
    state.generateText.mockResolvedValue({ text: "", finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1 } });
    state.streamText.mockImplementation(() => ({
      fullStream: (async function* () {
        yield { type: "text-delta", textDelta: "ok" };
        yield { type: "finish", finishReason: "stop", usage: { promptTokens: 1, completionTokens: 1 } };
      })(),
      usage: Promise.resolve({ promptTokens: 1, completionTokens: 1, totalTokens: 2 })
    }));
    const tools = {
      "fs.readFile": { parameters: z.object({}), execute: async () => "a" },
      "group.publishTask": { parameters: z.object({}), execute: async () => "b" }
    } as never;
    const result = await collect(gateway.streamWithFallback({
      traceId: "trace-toolname",
      expertId: "bot-group",
      system: "sys",
      prompt: "hi",
      endpointId: "toolname-ep",
      logicalModelId: "toolname-model",
      preferredModelId: "toolname-model",
      strict: true,
      tools
    }));
    expect(result).toMatchObject({ text: "ok", error: undefined });
    const sent = state.streamText.mock.calls[0][0] as { tools?: Record<string, unknown> };
    expect(Object.keys(sent.tools ?? {})).toEqual(["fs_readFile", "group_publishTask"]);
  });

  it("Provider 路由拿到的工具名同样已规范化", async () => {
    state.generate.mockImplementation(async (_id, _params, onEvent) => {
      onEvent?.({ type: "text-delta", text: "provider-tools-ok" });
      onEvent?.({ type: "finish", finishReason: "stop" });
      return { providerId: "plugin-provider" };
    });
    const gateway = new ModelPoolGateway();
    const stream = textStream(gateway, {
      tools: { "fs.readFile": { parameters: z.object({}), execute: async () => "a" } } as never
    });
    const result = await collect(stream);
    expect(result).toMatchObject({ text: "provider-tools-ok", error: undefined });
    const params = state.generate.mock.calls[0][1] as { tools?: Array<{ name: string }> };
    expect((params.tools ?? []).map((item) => item.name)).toEqual(["fs_readFile"]);
  });

  it("非锁定流式请求在候选 0 与候选 1 均产出 error part 时继续降级到候选 2", async () => {
    state.generate.mockImplementation(async (_id, _params, onEvent) => {
      onEvent?.({ type: "text-delta", text: "third-candidate-ok" });
      onEvent?.({ type: "finish", finishReason: "stop" });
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
