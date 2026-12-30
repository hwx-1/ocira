import { afterEach, describe, expect, it, vi } from "vitest";
import { ChatSendInputSchema } from "@myagent/protocol-sdk";
import { endpointEfforts, withReasoningEffort } from "./reasoning-effort.js";

vi.mock("../config.js", () => ({ daemonConfig: { homeDir: "/nonexistent/ocira-test" } }));
vi.mock("../db/sqlite.js", () => ({ daemonDb: {
  listLogicalModels: () => [], listPersistedEndpoints: () => [],
  getUsageStats: () => ({ totalCalls: 0, totalInputTokens: 0, totalOutputTokens: 0, perEndpoint: new Map() }),
  recordUsage: vi.fn()
} }));
vi.mock("../model-provider-runtime/global.js", () => ({ providerRegistry: { taskModels: () => [], routableModels: () => [] } }));
vi.mock("../system/settings.js", () => ({ engineSettings: { get: () => ({ models: { hiddenIds: [] } }) } }));
vi.mock("../system/cloud-session.js", () => ({ cloudSession: { status: () => ({ linked: true, cloudUrl: "https://relay.invalid", userId: "test" }), getCloudUrl: () => "https://relay.invalid", getAccessToken: async () => "fixture" } }));
import { ModelPoolGateway, modelPool } from "./gateway.js";
import { analyzeImages } from "./vision.js";
vi.mock("../system/attachments.js", () => ({ attachmentDataURL: () => "data:image/png;base64,AQID" }));
afterEach(() => vi.unstubAllGlobals());

describe("Bot reasoning effort", () => {
  it("validates the chat RPC and never treats arbitrary UI labels as wire parameters", () => {
    const messages = [{ role: "user", content: "hello" }];
    expect(ChatSendInputSchema.parse({ messages, reasoningEffort: "high" }).reasoningEffort).toBe("high");
    expect(ChatSendInputSchema.safeParse({ messages, reasoningEffort: "ultra" }).success).toBe(false);
    expect(ChatSendInputSchema.parse({ messages }).reasoningEffort).toBeUndefined();
  });

  it("only enables declared routes or known native API model IDs", () => {
    const base = { providerType: "openai-compatible" as const, actualModelName: "gpt-6.3-astra" };
    expect(endpointEfforts({ ...base, baseUrl: "https://api.openai.com/v1" })).toContain("max");
    expect(endpointEfforts({ ...base, baseUrl: "https://api.openai.com.proxy.invalid/v1" })).toEqual([]);
    expect(endpointEfforts({ ...base, providerType: "local-cli" })).toEqual([]);
    expect(endpointEfforts({ ...base, actualModelName: "gpt-4o" })).toEqual([]);
    expect(endpointEfforts({ ...base, baseUrl: "https://proxy.invalid", extraConfig: { reasoningEfforts: ["medium"] } })).toEqual(["medium"]);
    expect(endpointEfforts({ ...base, baseUrl: "https://api.deepseek.com", actualModelName: "deepseek-flash" })).toEqual(["low", "high", "max"]);
  });

  it("preserves Responses fields and omits effort and sampling changes by default", async () => {
    const sends: Record<string, unknown>[] = [];
    const base: typeof fetch = async (_input, init) => {
      sends.push(JSON.parse(String(init?.body)));
      return new Response("{}");
    };
    const input = { model: "alias", temperature: 0.2, reasoning: { summary: "auto" }, tools: [{ name: "tool" }] };
    await withReasoningEffort(base, "responses", "default")("https://relay.invalid", { body: JSON.stringify(input) });
    await withReasoningEffort(base, "responses", "high")("https://relay.invalid", { body: JSON.stringify(input) });
    expect(sends[0]).toEqual(input);
    expect(sends[1]).toEqual({ model: "alias", reasoning: { summary: "auto", effort: "high" }, tools: input.tools });
  });

  it("real AI SDK: forwards the saved effort to the wire on every step, blocks unsupported effort before I/O", async () => {
    const requests: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      requests.push(JSON.parse(String(init.body)));
      return new Response('data: {"id":"s","object":"chat.completion.chunk","created":1,"model":"gpt-5","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } });
    });
    const pool = new ModelPoolGateway();
    pool.registerLogicalModel({ id: "test", displayName: "Any alias", capabilities: ["reasoning", "tool_use"], contextWindow: 10000, fallbackIds: [] });
    pool.registerEndpoint({ endpointId: "ep-test", logicalModelId: "test", providerType: "openai-compatible",
      baseUrl: "https://api.openai.com/v1", actualModelName: "gpt-5", apiKey: "fixture", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    expect(pool.getSnapshot().taskModels?.find((item) => item.id === "ep-test")?.reasoningEfforts).toContain("high");
    const common = { traceId: "t", expertId: "e", system: "sys", contextManagedSteps: true, messages: [{ role: "user" as const, content: "test" }] };
    for (const effort of ["high", "low", "default"] as const) {
      const stream = pool.streamWithFallback({ ...common, ...pool.selectBotModel("test", effort) });
      for await (const part of stream.fullStream) if (part.type === "error") throw part.error;
    }
    expect(requests.map((r) => r.reasoning_effort)).toEqual(["high", "low", undefined]);
    expect(requests[0]).not.toHaveProperty("temperature");
    expect(() => pool.streamWithFallback({ ...common, ...pool.selectBotModel("test", "max") })).toThrow(/推理强度/);
    expect(requests).toHaveLength(3);
  });

  it("locked vision route uses native Responses with the BYOK token and effort; a text-only lock never leaks images", async () => {
    const requests: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      requests.push({ url: String(url), auth: new Headers(init.headers).get("Authorization"), body: JSON.parse(String(init.body)) });
      return new Response('data: {"type":"response.output_text.delta","delta":"ok","item_id":"item-1","output_index":0,"content_index":0}\n\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":2}}}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } });
    });
    for (const id of ["text-only", "vision-test"]) {
      modelPool.registerLogicalModel({ id, displayName: id, capabilities: id === "text-only" ? ["reasoning"] : ["vision"],
        contextWindow: 10000, fallbackIds: id === "text-only" ? ["vision-test"] : [] });
      modelPool.registerEndpoint({ endpointId: "ep-" + id, logicalModelId: id, providerType: "openai-compatible",
        baseUrl: "https://api.openai.com/v1", actualModelName: "gpt-6.3-astra", apiKey: "personal-fixture", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    }
    const images = ["AQID", "BAUG"].map(data => ({ filePath: "fixture", name: "fixture.png", mimeType: "image/png", dataUrl: "data:image/png;base64," + data }));
    await expect(analyzeImages(images, "help", undefined, modelPool.selectBotModel("text-only", "high"))).rejects.toThrow(/未发送图片/);
    expect(requests).toHaveLength(0);
    await expect(analyzeImages(images, "help", undefined, modelPool.selectBotModel("vision-test", "max"))).resolves.toBe("ok");
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(requests[0].body)).toMatch(/help.*AQID.*BAUG/);
    expect(requests[0]).toMatchObject({
      url: "https://api.openai.com/v1/responses", auth: "Bearer personal-fixture",
      body: { model: "gpt-6.3-astra", reasoning: { effort: "max" }, store: false, include: ["reasoning.encrypted_content"] }
    });
    expect(requests[0].body).not.toHaveProperty("reasoning_effort");
  });

  it("real AI SDK: cloud directory controls the Responses wire shape, not the alias", async () => {
    const requests: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      if (String(url).includes("/models?")) return Response.json({ data: [{
        id: "opaque", display_name: "Alias", protocol: "responses", pricing: { input_per_1k: 1, output_per_1k: 1 },
        reasoning_efforts: ["high"], capabilities: ["tool_use", "structured_output", "reasoning"]
      }] });
      requests.push(JSON.parse(String(init.body)));
      return new Response('data: {"type":"response.output_text.delta","delta":"ok","item_id":"item-1","output_index":0,"content_index":0}\n\ndata: {"type":"response.completed","response":{"usage":{"input_tokens":1,"output_tokens":2}}}\n\ndata: [DONE]\n\n',
        { headers: { "content-type": "text/event-stream" } });
    });
    const pool = new ModelPoolGateway();
    const models = (await pool.syncCloudModels()).taskModels;
    expect(models?.find((m) => m.actualModelName === "opaque")?.reasoningEfforts).toEqual(["high"]);
    const stream = pool.streamWithFallback({ traceId: "t", expertId: "e", system: "sys", prompt: "hi", ...pool.selectBotModel("cloud-opaque", "high") });
    for await (const part of stream.fullStream) if (part.type === "error") throw part.error;
    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ model: "opaque", reasoning: { effort: "high" } });
    expect(requests[0]).not.toHaveProperty("reasoning_effort");
  });
});
