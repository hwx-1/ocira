import { beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { zodSchema } from "ai";
import { DagExecutionPlanSchema } from "@myagent/protocol-sdk";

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
    generateObject: vi.fn(),
  streamText: vi.fn()
  };
});

vi.mock("ai", async (original) => ({
  ...await original<typeof import("ai")>(),
  generateText: state.generateText,
  generateObject: state.generateObject,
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

import * as cli from "./local-cli-runner.js";
import { TurnTiming } from "../context/turn-timing.js";
import { estimateContextTokens, isContextBudgetError } from "../context/compaction.js";
import { ModelPoolGateway, sanitizeModelToolNames } from "./gateway.js";
import { buildTurnConversationMessages } from "../orchestrator/turn-history.js";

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
    state.generateObject.mockReset();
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

  it("真实 SDK 到 Provider 回退重新装配固定 Skill，两个请求都完整保留规则", async () => {
    const gateway = new ModelPoolGateway();
    state.routable.mockImplementation(() => [{ ...state.providerModel, contextWindow: 64000 }]);
    state.generate.mockImplementation(async (_id, _params, onEvent) => {
      onEvent({ type: "text-delta", text: "接手" }); onEvent({ type: "finish", finishReason: "stop" });
      return { providerId: "plugin-provider" };
    });
    gateway.registerLogicalModel({ id: "first", displayName: "small", capabilities: ["coding", "tool_use"], contextWindow: 8192, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "small", logicalModelId: "first", providerType: "openai-compatible", actualModelName: "small",
      apiKey: "fixture", weight: 10, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    const full = "大技能正文" + "技".repeat(6000);
    const stream = gateway.streamWithFallback({ traceId: "t", expertId: "bot", endpointId: "small", preferredModelId: "first", strict: false,
      system: "role", messages: [{ role: "user", content: "继续" }], tools: { skill_host_read: { parameters: z.object({}) } },
      contextSources: [{ kind: "project-policy", text: "项目规则：禁止发版" }, { kind: "skill", pinned: true, index: "仅有目录", full }] });
    expect(await collect(stream)).toEqual({ text: "接手", error: undefined });
    const first = state.streamText.mock.calls[0][0];
    expect(first.system).toContain("项目规则：禁止发版");
    expect(first.system).toContain("仅有目录");
    expect(first.system).not.toContain("大技能正文");
    const next = state.generate.mock.calls[0][1];
    expect(next.system).toContain("项目规则：禁止发版");
    expect(next.system).toContain(full);
    expect(next.system).not.toContain("仅有目录");
  });

  it("同一份交接经失败切换重新按实际 Provider 窗口装配，不继承另一模型的删减", async () => {
    const gateway = new ModelPoolGateway();
    const core = '<ocira-group-handoff>{"group":"g","decision":"冻结接口"}</ocira-group-handoff>';
    const history = Array.from({ length: 12 }, (_, i) => ({ role: i % 2 ? "assistant" as const : "user" as const, content: "较长对话".repeat(100) }));
    const messages = [...history, { role: "user" as const, content: "我的当轮输入" }];
    const detail = "补充材料".repeat(400);
    state.routable.mockImplementation(() => [{ ...state.providerModel, contextWindow: 32000 }]);
    state.generate.mockImplementation(async (_id, _params, onEvent) => {
      onEvent({ type: "text-delta", text: "接手" }); onEvent({ type: "finish", finishReason: "stop" });
      return { providerId: "plugin-provider" };
    });
    gateway.registerLogicalModel({ id: "first", displayName: "small", capabilities: ["coding"], contextWindow: 2048, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "small", logicalModelId: "first", providerType: "openai-compatible", actualModelName: "small",
      apiKey: "fixture", weight: 10, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    const stream = gateway.streamWithFallback({ traceId: "t", expertId: "bot", endpointId: "small", preferredModelId: "first", strict: false,
      system: "role", groupHandoff: { core, historyLength: 12, details: [detail] }, messages, contextOwner: ["group", "g", "bot"] });
    expect(await collect(stream)).toEqual({ text: "接手", error: undefined });
    const first = state.streamText.mock.calls[0][0];
    expect(first.system).toContain(core);
    expect(first.system).not.toContain(detail);
    expect(first.messages.length).toBeLessThan(messages.length);
    expect(first.messages.at(-1).content).toBe("我的当轮输入");
    const next = state.generate.mock.calls[0][1];
    expect(next.system).toContain(core);
    expect(next.system).toContain(detail);
    expect(next.messages).toEqual(messages);
    expect(messages).toHaveLength(13);
    expect(state.generateText).not.toHaveBeenCalled();
  });

  it("最小窗口装不下必选交接时，strict 失败且零出站；Auto 跳过该通道，不计熔断", async () => {
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({ id: "small", displayName: "small", capabilities: ["coding"], contextWindow: 1024, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "small", logicalModelId: "small", providerType: "openai-compatible", actualModelName: "small",
      apiKey: "test", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    const core = "不可截断".repeat(300);
    const params = { traceId: "t", expertId: "e", endpointId: "small", preferredModelId: "small", system: "角色",
      prompt: "原始请求", groupHandoff: {core} };
    const strict = gateway.streamWithFallback({ ...params, strict: true });
    expect(String((await collect(strict)).error)).toContain("未截断");
    await expect(strict.usage).rejects.toThrow(/未截断/);
    expect(state.generate).not.toHaveBeenCalled();
    expect(state.streamText).not.toHaveBeenCalled();
    state.generate.mockImplementation(async (_id, _params, onEvent) => {
      onEvent({ type: "text-delta", text: "成功" }); onEvent({ type: "finish", finishReason: "stop" });
      return { providerId: "plugin-provider" };
    });
    expect((await collect(gateway.streamWithFallback({ ...params, strict: false }))).text).toBe("成功");
    expect(state.generate.mock.calls[0][1].system).toContain(core);
    expect(gateway.getSnapshot().endpoints.find(ep => ep.endpointId === "small")?.consecutiveFailures).toBe(0);
    expect(state.streamText).not.toHaveBeenCalled();
  });

  it("本地超预算不是通道故障：不发请求、不切换模型，连续三次也不熔断", async () => {
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({ id: "tiny", displayName: "tiny", capabilities: ["coding"], contextWindow: 1024, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "tiny", logicalModelId: "tiny", providerType: "openai-compatible", actualModelName: "small",
      apiKey: "fixture", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    const trace = new TurnTiming();
    const params = { traceId: "t", expertId: "e", endpointId: "tiny", preferredModelId: "tiny",
      system: "role", prompt: "不出站".repeat(1000) };
    for (const strict of [true, true, false]) {
      const stream = trace.run(() => gateway.streamWithFallback({ ...params, strict }));
      const result = await collect(stream).catch(error => ({ error }));
      expect(isContextBudgetError(result.error)).toBe(true);
      await expect(stream.usage).rejects.toMatchObject({ code: "CONTEXT_BUDGET_EXCEEDED" });
    }
    expect(trace.snapshot()).toMatchObject({ contextWindow: 1024, contextRejections: 3, attempts: 0, fallbacks: 0 });
    expect(gateway.getSnapshot().endpoints.find(e => e.endpointId === "tiny")).toMatchObject({ consecutiveFailures: 0, status: "healthy" });
    expect(state.generate).not.toHaveBeenCalled();
    expect(state.streamText).not.toHaveBeenCalled();
    expect(state.recordUsage).not.toHaveBeenCalled();
  });

  it("Auto 可在首个请求前按备选窗口重算规划与执行，不能把必需消息送入摘要或修改原历史", async () => {
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({ id: "tiny", displayName: "tiny", capabilities: ["coding", "reasoning"], contextWindow: 1024, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "tiny", logicalModelId: "tiny", providerType: "openai-compatible", actualModelName: "small",
      apiKey: "fixture", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    state.generate.mockImplementation(async (_id, _params, emit) => {
      emit({ type: "text-delta", text: '{"ok":true}' });
      emit({ type: "finish", finishReason: "stop" });
      return { providerId: "plugin-provider" };
    });
    const params = { traceId: "t", expertId: "e", preferredModelId: "tiny", strict: false, system: "只改导出模块，禁止上传" };
    const prompt = "当前必要请求".repeat(180);
    const messages = Array.from({ length: 7 }, (_, i) => ({
      role: i % 2 ? "assistant" as const : "user" as const, content: i === 6 ? prompt : "旧材料"
    }));
    const original = structuredClone(messages);
    expect(await collect(gateway.streamWithFallback({ ...params, messages }))).toEqual({ text: '{"ok":true}', error: undefined });
    expect(state.generate.mock.calls[0][1]).toMatchObject({ system: params.system, messages: original });
    expect(messages).toEqual(original);
    await expect(gateway.generateStructuredWithFallback({ ...params, prompt, schema: z.object({ ok: z.boolean() }) }))
      .resolves.toMatchObject({ object: { ok: true } });
    expect(state.generate.mock.calls[1][1].messages[0].content).toContain(prompt);
    expect(state.generate).toHaveBeenCalledTimes(2);
    expect(state.generateObject).not.toHaveBeenCalled();
    expect(state.generateText).not.toHaveBeenCalled();
    expect(state.streamText).not.toHaveBeenCalled();
  });

  it("Auto 不改道绕过错误工具历史或摘要后的预算失败", async () => {
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({ id: "tiny", displayName: "tiny", capabilities: ["coding"], contextWindow: 1024, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "tiny", logicalModelId: "tiny", providerType: "openai-compatible", actualModelName: "small",
      apiKey: "fixture", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    const params = { traceId: "t", expertId: "e", preferredModelId: "tiny", strict: false, system: "角色" };
    const history = [{ role: "user" as const, content: "任务" }, { role: "assistant" as const, content: "日志".repeat(800) }];
    const bad = gateway.streamWithFallback({ ...params, messages: [...history, { role: "tool", content: [
      { type: "tool-result", toolCallId: "missing", toolName: "write", result: "applied" }
    ] }] });
    expect(String((await collect(bad).catch(error => ({ error }))).error)).toContain("未配对");
    expect(state.generateText).not.toHaveBeenCalled();
    const postSummary = gateway.streamWithFallback({ ...params, messages: [...history,
      { role: "user", content: "问题" }, { role: "assistant", content: "不可省略的近况".repeat(140) },
      { role: "user", content: "继续" }, { role: "assistant", content: "中断" }, { role: "user", content: "现在接手" }] });
    expect(isContextBudgetError((await collect(postSummary).catch(error => ({ error }))).error)).toBe(true);
    expect(state.generateText).toHaveBeenCalledOnce();
    expect(state.generate).not.toHaveBeenCalled();
    expect(state.streamText).not.toHaveBeenCalled();
  });

  it("Provider v1 仅保留真实图片输入：正文协议不变，换图重算，摘要不含图片字节", async () => {
    const gateway = new ModelPoolGateway();
    state.routable.mockImplementation(() => [{ ...state.providerModel, capabilities: ["vision"], contextWindow: 8192 }]);
    const summaries: string[] = [], turns: Array<{ content: string }[]> = [];
    state.generate.mockImplementation(async (_id, params, emit) => {
      const summary = params.requestId.includes("-compact-");
      if (summary) summaries.push(JSON.stringify(params.messages));
      else turns.push(params.messages);
      emit({ type: "text-delta", text: summary ? "摘要" : "完成" });
      emit({ type: "finish", finishReason: "stop" });
      return { providerId: "plugin-provider" };
    });
    const parts = (data: string) => [{ type: "text", text: "同名 export.gif" },
      { type: "image", image: "data:image/gif;base64," + data }];
    const send = async (data: string, pasted = false) => {
      const messages = [
        { role: "user", content: "只改导出模块，禁止上传" }, { role: "assistant", content: "日志".repeat(3500) },
        { role: "user", content: pasted ? JSON.stringify(parts(data)) : parts(data) }, { role: "assistant", content: "收到" },
        { role: "user", content: "核对" }, { role: "assistant", content: "完成" }, { role: "user", content: "继续" }
      ];
      expect(await collect(textStream(gateway, { messages, tier: "vision", ociraSessionId: "same" })))
        .toMatchObject({ text: "完成" });
      expect(turns.at(-1)?.some(message => message.content === JSON.stringify(parts(data)))).toBe(!pasted);
    };
    const a = "R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==";
    const b = "R0lGODlhAQABAIAAAAAAEP///ywAAAAAAQABAAACAUwAOw==";
    await send(a);
    const cold = summaries.length;
    expect(cold).toBeGreaterThan(0);
    await send(a);
    expect(summaries).toHaveLength(cold);
    await send(b);
    expect(summaries.length).toBeGreaterThan(cold);
    expect(summaries.every(raw => !raw.includes(a) && !raw.includes(b))).toBe(true);
    expect(JSON.stringify(turns.at(-1))).not.toContain(a);
    const beforePaste = summaries.length;
    await send(b, true);
    expect(summaries.length).toBeGreaterThan(beforePaste); // the wire strings are equal, their trusted types are not
  });

  it("个人模型旧占位 128k 不当作容量；显式声明后普通对话和群聊使用同一窗口", async () => {
    const gateway = new ModelPoolGateway();
    const id = "personal-test";
    gateway.registerLogicalModel({ id, displayName: id, capabilities: ["coding"], contextWindow: 128_000, fallbackIds: [] });
    const endpoint = { endpointId: "ep-" + id, logicalModelId: id, providerType: "openai-compatible" as const, actualModelName: "small",
      apiKey: "fixture", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 };
    const params = { traceId: "t", expertId: "e", endpointId: endpoint.endpointId, preferredModelId: id, strict: true,
      system: "role", prompt: "长文".repeat(3000) };
    gateway.registerEndpoint(endpoint);
    for (const groupHandoff of [undefined, { core: "交接" }]) {
      const result = await collect(gateway.streamWithFallback({ ...params, groupHandoff }));
      expect(result.error).toMatchObject({ code: "CONTEXT_BUDGET_EXCEEDED", contextWindow: 8192 });
    }
    expect(state.streamText).not.toHaveBeenCalled();
    gateway.registerEndpoint({ ...endpoint, extraConfig: { personalWindowDeclared: true } });
    state.streamText.mockImplementation(() => ({
      fullStream: (async function* () { yield { type: "text-delta", textDelta: "完成" }; })()
    }));
    for (const groupHandoff of [undefined, { core: "交接" }]) {
      const result = await collect(gateway.streamWithFallback({ ...params, groupHandoff }));
      expect(result.text).toBe("完成");
    }
    expect(state.streamText).toHaveBeenCalledTimes(2);
  });

  it("Provider 仅交付截断替换帧后，下一步即使发生窗口拒绝也不能透明换模型", async () => {
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({ id: "backup", displayName: "large", capabilities: ["coding"], contextWindow: 32000, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "backup", logicalModelId: "backup", providerType: "openai-compatible", actualModelName: "large",
      apiKey: "fixture", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    // Some providers return the replacement only at completion, with no text delta at all.
    state.generate.mockImplementation(async (_id, _request, emit) => {
      emit({ type: "finish", finishReason: "length" });
      return { providerId: "plugin-provider", replacement: "必须保留的内容".repeat(1600) };
    });
    const stream = textStream(gateway, {
      strict: false, endpointId: undefined, actualModelName: undefined, preferredModelId: providerId, tier: "coding"
    });
    const result = await collect(stream).catch(error => ({ error }));
    expect(isContextBudgetError(result.error)).toBe(true);
    expect(state.generate).toHaveBeenCalledOnce();
    expect(state.streamText).not.toHaveBeenCalled();
    expect(state.generateText).not.toHaveBeenCalled();
  });

  it("Provider 已接收工具后不能因固定审批回执超限而降级、重放或发起摘要", async () => {
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({ id: "backup", displayName: "large", capabilities: ["coding", "tool_use"], contextWindow: 128000, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "backup", logicalModelId: "backup", providerType: "openai-compatible", actualModelName: "large",
      apiKey: "fixture", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    const execute = vi.fn(async () => ({ decision: "denied", feedback: "不可裁剪".repeat(2500) }));
    state.generate.mockImplementation(async (_id, _request, emit) => {
      emit({ type: "tool-call", id: "decision-1", name: "user_ask", arguments: "{}" });
      emit({ type: "finish", finishReason: "tool-calls" });
      return { providerId: "plugin-provider" };
    });
    const stream = textStream(gateway, {
      strict: false, endpointId: undefined, actualModelName: undefined, preferredModelId: providerId, tier: "coding",
      groupHandoff: { core: "不能丢约定" }, tools: { user_ask: { parameters: z.object({}), execute } }
    });
    const result = await collect(stream).catch(error => ({ error }));
    expect(isContextBudgetError(result.error)).toBe(true);
    expect(execute).toHaveBeenCalledOnce();
    expect(state.generate).toHaveBeenCalledOnce();
    expect(state.streamText).not.toHaveBeenCalled();
    expect(state.recordFailure).not.toHaveBeenCalled();
  });

  it("CLI 与 Provider 的规划提示允许省略 writePaths，也能解析旧响应中的 null", async () => {
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({ id: "planner", displayName: "Planner", capabilities: ["reasoning"], contextWindow: 8192, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "planner-cli", logicalModelId: "planner", providerType: "local-cli", actualModelName: "mock",
      apiKey: "", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0, extraConfig: { cliKind: "codex", cliPath: "/fixture/codex" } });
    const plan = { goalSummary: "计算", nodes: [{ id: "one", title: "回答", instruction: "计算 31 + 16", expertId: "general", writePaths: null }] };
    const text = JSON.stringify(plan);
    const run = vi.spyOn(cli, "collectLocalCliText").mockResolvedValue({ text, usage: { promptTokens: 40, completionTokens: 10 } });
    state.generate.mockImplementation(async (_id, _params, emit) => {
      emit({ type: "text-delta", text });
      emit({ type: "finish", finishReason: "stop" });
      return { providerId: "plugin-provider" };
    });
    try {
      const params = { traceId: "plan", expertId: "system-orchestrator", strict: true,
        system: "只规划", prompt: "计算", schema: DagExecutionPlanSchema };
      const expected = DagExecutionPlanSchema.parse(plan);
      expect(expected.nodes[0].writePaths).toBeUndefined();
      for (const [endpointId, preferredModelId] of [["planner-cli", "planner"], [providerId, providerId]]) {
        const result = await gateway.generateStructuredWithFallback({ ...params, endpointId, preferredModelId });
        expect(result).toEqual({ object: expected, usedEndpoint: endpointId });
      }
      for (const prompt of [run.mock.calls[0][0].messages[0].content, state.generate.mock.calls[0][1].messages[0].content]) {
        const schema = JSON.parse(prompt.slice(prompt.indexOf("{")));
        const item = schema.properties.nodes.items;
        expect(item.required).not.toContain("writePaths");
        expect(item.properties.writePaths).toMatchObject({ type: "array", maxItems: 16 });
        expect(item.required).toContain("instruction");
      }
    } finally {
      run.mockRestore();
    }
  });

  it("结构化规划也保留交接，未知窗口提供保守上限，不把 schema 当作可裁剪历史", async () => {
    const gateway = new ModelPoolGateway();
    state.generate.mockImplementation(async (_id, _params, onEvent) => {
      onEvent({ type: "text-delta", text: '{"ok":true}' }); onEvent({ type: "finish", finishReason: "stop" });
      return { providerId: "plugin-provider" };
    });
    const params = {traceId: "t", expertId: "e", endpointId: providerId, preferredModelId: providerId, strict: true,
      system: "role", prompt: "任务", schema: z.object({ ok: z.boolean() })};
    await gateway.generateStructuredWithFallback({ ...params, groupHandoff: {core:"交接 v4", details:["细节".repeat(5000)]} });
    expect(state.generate.mock.calls[0][1].system).toBe("role\n\n交接 v4");
    expect(state.generate.mock.calls[0][1].messages[0].content).toContain("JSON Schema");
    await expect(gateway.generateStructuredWithFallback({ ...params, groupHandoff: {core:"交接".repeat(5000)} })).rejects.toThrow(/未截断/);
    expect(state.generate).toHaveBeenCalledTimes(1);
  });

  it("普通 SDK 规划按选中的实际路由入场，schema 计入预算且不计熔断", async () => {
    const gateway = new ModelPoolGateway();
    const logical = { id: "personal-planner", displayName: "自定义规划模型", capabilities: ["reasoning" as const], contextWindow: 128000, fallbackIds: [] };
    const ep = { endpointId: "personal-planner-ep", logicalModelId: logical.id, providerType: "openai-compatible" as const,
      actualModelName: "my-alias", apiKey: "fixture", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 };
    gateway.registerLogicalModel(logical);
    gateway.registerEndpoint(ep);
    const params = { endpointId: ep.endpointId, preferredModelId: logical.id, strict: true,
      traceId: "normal-planner", expertId: "system-orchestrator", system: "只规划", prompt: "本轮需求不能被裁剪",
      schema: z.object({ ok: z.boolean().describe("响应的固定结构".repeat(1000)) }) };
    const marks = new TurnTiming();
    await expect(marks.run(() => gateway.generateStructuredWithFallback(params))).rejects.toMatchObject({
      code: "CONTEXT_BUDGET_EXCEEDED", contextWindow: 8192, breakdown: { toolsTokens: expect.any(Number) }
    });
    expect(marks.snapshot()).toMatchObject({ contextWindow: 8192, contextInputLimit: 6553, contextRejections: 1, plans: 1, attempts: 0 });
    expect(state.generate).not.toHaveBeenCalled();
    expect(state.generateObject).not.toHaveBeenCalled();
    expect(state.recordUsage).not.toHaveBeenCalled();
    expect(ep.consecutiveFailures).toBe(0);

    gateway.registerEndpoint({ ...ep, extraConfig: { personalWindowDeclared: true } });
    state.generateObject.mockResolvedValue({ object: { ok: true }, usage: { promptTokens: 50, completionTokens: 10 } });
    await expect(gateway.generateStructuredWithFallback(params)).resolves.toEqual({ object: { ok: true }, usedEndpoint: ep.endpointId });
    expect(state.generateObject).toHaveBeenCalledOnce();
    expect(state.generateObject.mock.calls[0][0]).toMatchObject({ schema: params.schema, system: params.system, prompt: params.prompt });
  });

  it("SDK 规划按 SDK 展开的复用 schema 而非链接引用估算，超预算时不发请求", async () => {
    const gateway = new ModelPoolGateway();
    const logical = { id: "structured-sdk", displayName: "SDK", capabilities: ["reasoning" as const], contextWindow: 8192, fallbackIds: [] };
    const ep = { endpointId: "structured-sdk", logicalModelId: logical.id, providerType: "openai-compatible" as const,
      actualModelName: "sdk-fixture", apiKey: "fixture", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 };
    gateway.registerLogicalModel(logical);
    gateway.registerEndpoint(ep);
    const reused = z.string().describe("复用约束".repeat(500));
    const params = { endpointId: ep.endpointId, strict: true, traceId: "exact-schema", expertId: "system-orchestrator",
      system: "角色", prompt: "任务", schema: z.object({ one: reused, two: reused, three: reused }) };
    const actualSchemaTokens = estimateContextTokens(zodSchema(params.schema).jsonSchema);
    expect(actualSchemaTokens).toBeGreaterThan(6553);
    await expect(gateway.generateStructuredWithFallback(params)).rejects.toMatchObject({
      code: "CONTEXT_BUDGET_EXCEEDED", breakdown: { toolsTokens: actualSchemaTokens }
    });
    expect(state.generateObject).not.toHaveBeenCalled();
  });

  it("普通 Provider 规划采用注册窗口，失败于本地而不是插件；放宽后仍原样校验 JSON", async () => {
    const gateway = new ModelPoolGateway();
    const params = { traceId: "provider-planner", expertId: "system-orchestrator", endpointId: providerId,
      preferredModelId: providerId, strict: true, schema: z.object({ ok: z.boolean() }),
      system: "专业角色规范".repeat(1200), prompt: "用户请求" };
    await expect(gateway.generateStructuredWithFallback(params)).rejects.toMatchObject({
      code: "CONTEXT_BUDGET_EXCEEDED", contextWindow: 8192
    });
    expect(state.generate).not.toHaveBeenCalled();
    expect(state.recordFailure).not.toHaveBeenCalled();
    state.routable.mockImplementation(() => [{ ...state.providerModel, contextWindow: 32_768 }]);
    state.generate.mockImplementation(async (_id, _request, emit) => {
      emit({ type: "text-delta", text: '{"ok":true}' });
      emit({ type: "finish", finishReason: "stop" });
      return { providerId: "plugin-provider" };
    });
    await expect(gateway.generateStructuredWithFallback(params)).resolves.toEqual({ object: { ok: true }, usedEndpoint: providerId });
    expect(state.generate).toHaveBeenCalledOnce();
    expect(state.generate.mock.calls[0][1]).toMatchObject({ system: params.system,
      messages: [{ role: "user", content: expect.stringMatching(/^用户请求.*JSON Schema/s) }] });
  });

  it("普通任务的 8K 长答续跑可在 SDK 与 Provider 上使用同一份原始历史和当前指令", async () => {
    const gateway = new ModelPoolGateway();
    const ep = { endpointId: "sdk-followup", logicalModelId: "sdk-followup", providerType: "openai-compatible" as const,
      actualModelName: "deepseek-alias", apiKey: "fixture", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 };
    gateway.registerLogicalModel({ id: ep.logicalModelId, displayName: "8K", capabilities: ["coding"], contextWindow: 8192, fallbackIds: [] });
    gateway.registerEndpoint(ep);
    state.generate.mockImplementation(async (_id, _request, emit) => {
      emit({ type: "text-delta", text: "Provider 完成" });
      emit({ type: "finish", finishReason: "stop" });
      return { providerId: "plugin-provider" };
    });
    state.streamText.mockImplementation(() => ({ fullStream: (async function* () {
      yield { type: "text-delta", textDelta: "SDK 完成" };
    })() }));
    const messages = buildTurnConversationMessages({ originalPrompt: "只检查，禁止修改", transcript: [
      { id: 1, taskId: "t", round: 1, role: "user", content: "只检查，禁止修改", createdAt: 1 },
      { id: 2, taskId: "t", round: 1, role: "assistant", content: "完整内容".repeat(3000), status: "completed", createdAt: 2 }
    ], events: [], currentRound: 2, currentPrompt: "继续定位原因" });
    const before = structuredClone(messages);
    const provider = await collect(textStream(gateway, { messages: [...messages] }));
    const sdk = await collect(textStream(gateway, { endpointId: ep.endpointId, actualModelName: ep.actualModelName, source: undefined,
      logicalModelId: ep.logicalModelId, preferredModelId: ep.logicalModelId, messages: [...messages] }));
    expect(provider.text).toBe("Provider 完成");
    expect(sdk.text).toBe("SDK 完成");
    for (const request of [state.generate.mock.calls[0][1], state.streamText.mock.calls[0][0]]) {
      expect(request.messages).toEqual([
        messages[0], { role: "assistant", content: expect.stringMatching(/答复节选/) }, messages[2]
      ]);
    }
    expect(messages).toEqual(before);
    expect(state.generate).toHaveBeenCalledOnce();
    expect(state.streamText).toHaveBeenCalledOnce();
    expect(state.generateText).not.toHaveBeenCalled();
  });

  it("原生 CLI 强制无痕携带本轮完整交接，拒绝先前会话；超限时不会启动可写进程", async () => {
    const gateway = new ModelPoolGateway();
    const core = "<ocira-group-handoff>交接 V7</ocira-group-handoff>";
    gateway.registerLogicalModel({ id: "codex-test", displayName: "Codex", capabilities: ["coding"], contextWindow: 2048, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "codex-ep", logicalModelId: "codex-test", providerType: "local-cli", actualModelName: "mock",
      apiKey: "", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0, extraConfig: { cliKind: "codex", cliPath: "/fixture/codex" } });
    const run = vi.spyOn(cli, "runLocalCliStream").mockImplementation(() => ({
      textStream: (async function* () { yield "完成"; })(),
      usage: Promise.resolve({promptTokens: 50, completionTokens: 2})
    }));
    try {
      const getCliSessionId = vi.fn(() => "old-session");
      const params = { traceId: "t", expertId: "bot", endpointId: "codex-ep", preferredModelId: "codex-test", strict: true,
        system: "角色", prompt: "请继续", ephemeral: false, ociraSessionId: "old", getCliSessionId, allowWrite: true, cwd: "/fixture" };
      const response = await collect(gateway.streamWithFallback({ ...params, groupHandoff: {core} }));
      expect(response.text).toBe("完成");
      expect(getCliSessionId).not.toHaveBeenCalled();
      const command = cli.buildLocalCliCommand(run.mock.calls[0][0]);
      expect(command.stdin).toContain(core);
      expect(command.stdin).toContain("请继续");
      expect(command.args).toContain("--ephemeral");
      expect(command.args).not.toContain("resume");
      const commit = vi.fn();
      const rejected = await collect(gateway.streamWithFallback({ ...params, groupHandoff: {core: core.repeat(120)}, onCandidateCommit: commit }));
      expect(String(rejected.error)).toContain("未截断");
      expect(commit).not.toHaveBeenCalled();
      expect(run).toHaveBeenCalledTimes(1);
    } finally { run.mockRestore(); }
  });

  it("OpenClaw 同一份约定可续接，变更或撤销后绝不回落到原始会话 ID", async () => {
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({ id: "openclaw-test", displayName: "OpenClaw", capabilities: ["coding"], contextWindow: 8192, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "openclaw-ep", logicalModelId: "openclaw-test", providerType: "local-cli", actualModelName: "mock",
      apiKey: "", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0, extraConfig: { cliKind: "openclaw", cliPath: "/fixture/openclaw" } });
    const sessions: string[] = [];
    const run = vi.spyOn(cli, "runLocalCliStream").mockImplementation((input) => {
      const args = cli.buildLocalCliCommand(input).args;
      expect(args).toContain("--session-id");
      const id = args[args.indexOf("--session-id") + 1];
      sessions.push(id);
      input.onSessionId?.(id);
      return { textStream: (async function* () { yield "完成"; })(), usage: Promise.resolve({ promptTokens: 50, completionTokens: 2 }) };
    });
    let cached: string | undefined;
    const send = async (text?: string) => {
      const response = await collect(gateway.streamWithFallback({
        traceId: "t", expertId: "user-chat", endpointId: "openclaw-ep", preferredModelId: "openclaw-test", strict: true,
        system: "system", prompt: "为什么？", ephemeral: false, ociraSessionId: "shared-chat-id", contextOwner: ["chat", "id", "", "desktop"],
        getCliSessionId: () => cached, onCliSessionId: (_key, id) => { cached = id; },
        contextSources: text ? [{ kind: "project-policy", origin: "agents", text }] : []
      }));
      expect(response.text).toBe("完成");
    };
    try {
      await send("rule-one");
      await send("rule-one");
      await send("rule-two");
      cached = undefined; // the desktop's outer fingerprint rejected the stale entry
      await send();
      await send();
      expect(sessions).not.toContain("shared-chat-id");
      expect(sessions[0]).toBe(sessions[1]);
      expect(sessions[3]).toBe(sessions[4]);
      expect(new Set(sessions).size).toBe(3);
      expect(run.mock.calls[1][0].cliSessionId).toBe(sessions[0]);
      expect(run.mock.calls[2][0].cliSessionId).toBeUndefined();
      expect(run.mock.calls[3][0].cliSessionId).toBeUndefined();
    } finally { run.mockRestore(); }
  });

  it("交接随轮次更新时摘要缓存必须隔离；失败候选不得改写调用者历史", async () => {
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({ id: "sdk", displayName: "sdk", capabilities: ["coding"], contextWindow: 10000, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "sdk", logicalModelId: "sdk", providerType: "openai-compatible", actualModelName: "mock",
      apiKey: "fixture", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    state.generateText.mockResolvedValue({ text: "历史摘要", finishReason: "stop", usage: {promptTokens: 1, completionTokens: 2} });
    const messages = Array.from({ length: 11 }, (_, i) => ({role: i % 2 ? "assistant" as const : "user" as const, content: "文".repeat(800) }));
    const before = JSON.stringify(messages);
    const request = (core: string) => collect(gateway.streamWithFallback({
      traceId: "task", expertId: "bot", endpointId: "sdk", preferredModelId: "sdk", strict: true,
      contextOwner: ["group", "g", "a"], system: "系统", groupHandoff: {core}, messages
    }));
    expect((await request("v1")).error).toBeInstanceOf(Error);
    expect(state.generateText).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(messages)).toBe(before);
    await request("v1");
    expect(state.generateText).toHaveBeenCalledTimes(2);
    await request("v2");
    expect(state.generateText).toHaveBeenCalledTimes(4);
    expect(state.streamText.mock.calls[2][0].system).toBe("系统\n\nv2");
    expect(JSON.stringify(messages)).toBe(before);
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
