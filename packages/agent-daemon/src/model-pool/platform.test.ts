import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { DagExecutionPlanSchema } from "@myagent/protocol-sdk";
import { PlatformSessionStore } from "./gateway/platform-store.js";
import { ModelPoolGateway } from "./gateway.js";
import { createLanguageModel } from "./gateway/language-model.js";
import { ModelPoolState } from "./gateway/state.js";
import { platformWire } from "./gateway/platform-wire.js";
import { parseModels } from "./gateway/platform-api.js";
import { publicTextStream } from "./text-continuation.js";
import { StreamContinuationCapture } from "../orchestrator/stream-continuation.js";
import type { CoreMessage } from "ai";

const mocks = vi.hoisted(() => ({ userId: "owner", expired: false, usage: vi.fn() }));
vi.mock("../config.js", () => ({ daemonConfig: { homeDir: "/nonexistent/ocira-test" } }));
vi.mock("../db/sqlite.js", () => ({ daemonDb: {
  listLogicalModels: () => [], listPersistedEndpoints: () => [],
  getUsageStats: () => ({ perEndpoint: new Map() }), recordUsage: mocks.usage
} }));
vi.mock("../system/cloud-session.js", () => ({ cloudSession: {
  status: () => ({ userId: mocks.userId, state: mocks.expired ? "expired" : mocks.userId ? "ready" : "signed-out" }), getCloudUrl: () => "", getAccessToken: async () => null
} }));
vi.mock("../model-provider-runtime/global.js", () => ({ providerRegistry: { taskModels: () => [], routableModels: () => [] } }));
vi.mock("../system/settings.js", () => ({ engineSettings: { get: () => ({ models: { hiddenIds: [] } }) } }));

const origins = { platformName: "Research", authMethod: "lark", apiOrigin: "https://api.test.example", webOrigin: "https://test.example" };
const channel = { auth_app_id: "123", display_name: "Corp", provider: "lark" };
const entry = { id: "45", model_id: "other/model-a", display_name: "Model A", sdk_messages_supported: true,
  properties: { context_window: { value: 32000 } }, capabilities: { tool_call: true, vision: true } };
const quota = { unlimited: false, summary: { month_calls: 7, month_tokens: 108, month_cost: "3.500001" },
  periods: [{ period: "monthly", consumed: "3.5", remaining: "6.5",
  percent: 35, unlimited: false, exceeded: false }] };
const answer = { type: "message", id: "msg-1", role: "assistant", model: entry.model_id,
  content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 5, output_tokens: 0 } };

type StreamFrame = { type: string; [key: string]: unknown };
function stream(events: StreamFrame[] = [
  { type: "message_start", message: answer },
  { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
  { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "hello" } },
  { type: "content_block_stop", index: 0 },
  { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null }, usage: { output_tokens: 1 } },
  { type: "message_stop" }
]) {
  return new Response(events.map(item => "event: " + item.type + "\ndata: " + JSON.stringify(item) + "\n\n").join(""),
    { headers: { "Content-Type": "text/event-stream" } });
}

function mockStorage() {
  const home = mkdtempSync(join(tmpdir(), "ocira-platform-test-"));
  const entries = new Map<string, string>();
  const secrets = {
    get: vi.fn(async ({ name }: { name: string }) => entries.get(name) ?? null),
    set: vi.fn(async ({ name, value }: { name: string; value: string }) => { entries.set(name, value); }),
    delete: vi.fn(async ({ name }: { name: string }) => entries.delete(name))
  };
  const store = new PlatformSessionStore(home, () => secrets);
  return { home, secrets, entries, store, clean: () => rmSync(home, { recursive: true, force: true }) };
}

function fixture(store?: PlatformSessionStore) {
  const pool = new ModelPoolGateway(store);
  const data = {
    organizations: [{ id: "12", name: "Team" }], channels: [channel], quotaStatus: 200, status: 200,
    calls: [] as RequestInit[], login: [] as unknown[], models: [entry]
  };
  const http = vi.fn(async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const ok = (value: unknown) => Response.json({ code: 0, data: value });
    if (url.pathname.endsWith("/enabled")) return ok(data.channels);
    if (url.pathname.endsWith("/authorize-url")) return ok({
      authorize_url: "https://accounts.larksuite.com/open-apis/authen/v1/authorize" + url.search
    });
    if (url.pathname.endsWith("/auth-apps/login")) {
      data.login.push(JSON.parse(String(init.body)));
      return ok({ access_token: "sample-private-token" });
    }
    if (url.pathname.endsWith("/corps/mine/list")) return ok(data.organizations);
    if (url.pathname.endsWith("/users/mine/info")) return ok({ user: { name: "A" }, staff: { id: "82", name: "B" } });
    if (url.pathname.endsWith("/models")) return Response.json({ data: data.models, has_more: false });
    if (url.pathname.endsWith("/quota/mine/usage")) {
      return data.quotaStatus === 200 ? ok(quota) : new Response(null, { status: data.quotaStatus });
    }
    if (url.pathname === "/sdk/v1/messages") {
      data.calls.push(init);
      if (data.status === 401) return Response.json({ code: 401, msg: "expired" });
      if (data.status !== 200) return new Response(null, { status: data.status });
      const body = JSON.parse(String(init.body));
      if (body.stream) return stream();
      if (!body.tools) return Response.json({ ...answer, stop_reason: "end_turn",
        content: [{ type: "text", text: "OK" }], usage: { input_tokens: 10, output_tokens: 1 } });
      return Response.json({ ...answer, stop_reason: "tool_use", content: [
        { type: "tool_use", id: "t1", name: body.tools[0].name, input: { ready: true } }
      ] });
    }
    throw new Error("unexpected request");
  });
  vi.stubGlobal("fetch", http);
  const start = async () => {
    const flow = await pool.platform.begin(origins);
    const state = new URL(flow.authorizeUrl!).searchParams.get("state");
    return origins.webOrigin + "/login?code=sample-code&state=" + state;
  };
  const login = async () => pool.platform.complete(await start());
  const options = () => pool.getSnapshot().taskModels!.filter(item => item.source === "platform");
  const plan = (id: string) => pool.generateStructuredWithFallback({
    preferredModelId: id, traceId: "t", expertId: "e", schema: z.object({ ready: z.boolean() }), system: "plan", prompt: "ok?"
  });
  return { data, http, pool, start, login, options, plan };
}

describe("Platform desktop session", () => {
  beforeEach(() => { mocks.userId = "owner"; });
  afterEach(() => { vi.unstubAllGlobals(); });

  it("accepts an omitted write scope encoded as null in a Messages planning tool call", async () => {
    const { login, pool, http, options } = fixture();
    await login();
    const selection = await pool.selectTaskModel({ mode: "manual", modelId: options()[0].id }, true);
    const node = { id: "one", title: "回答", instruction: "计算 31 + 16", expertId: "general" };
    http.mockImplementationOnce(async (_url, init) => {
      const tool = JSON.parse(String(init.body)).tools[0];
      const input = { goalSummary: "计算", nodes: [{ ...node, writePaths: null }] };
      return Response.json({ ...answer, stop_reason: "tool_use", content: [
        { type: "tool_use", id: "t1", name: tool.name, input }
      ] });
    });
    const { object } = await pool.generateStructuredWithFallback({
      ...selection, traceId: "plan", expertId: "system-orchestrator",
      schema: DagExecutionPlanSchema, system: "只规划", prompt: "计算"
    });
    expect(object.nodes).toEqual([{ ...node, dependsOn: [], isVerificationStep: false }]);
    expect(object.nodes[0].writePaths).toBeUndefined();
  });

  it("settles a complete Messages response even when the transport never closes", async () => {
    const { login, pool, http, options } = fixture();
    await login();
    const selection = await pool.selectTaskModel({ mode: "manual", modelId: options()[0].id }, false);
    const wire = new TextEncoder().encode(await stream().text());
    const cancel = vi.fn();
    http.mockClear();
    http.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(wire.slice(0, -4));
        controller.enqueue(wire.slice(-4));
      },
      cancel
    }), { headers: { "Content-Type": "text/event-stream" } }));
    const response = pool.streamWithFallback({ ...selection, traceId: "t", expertId: "e", system: "chat", prompt: "hi" });
    const parts = [];
    for await (const part of response.fullStream) parts.push(part);
    expect(parts.filter(p => p.type === "text-delta").map(p => p.textDelta).join("")).toBe("hello");
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: "stop", usage: { completionTokens: 1 } });
    expect(http).toHaveBeenCalledOnce();
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("replaces a group draft exactly once when a truncated Messages response retries with different text", async () => {
    const { login, pool, http, options } = fixture();
    await login();
    const selection = await pool.selectTaskModel({ mode: "manual", modelId: options()[0].id }, false);
    http.mockClear().mockResolvedValueOnce(stream([
      { type: "message_start", message: answer },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "半段回复" } },
      { type: "content_block_stop", index: 0 }
    ])).mockResolvedValueOnce(stream());
    const onBufferedReplay = vi.fn();
    const response = pool.streamWithFallback({
      ...selection, traceId: "t", expertId: "e", system: "chat", prompt: "hi", onBufferedReplay
    });
    const parts = [];
    for await (const part of publicTextStream(response.fullStream)) parts.push(part);
    expect(http).toHaveBeenCalledTimes(2);
    expect(onBufferedReplay).toHaveBeenCalled();
    expect(parts.filter(p => p.type === "text-delta").map(p => p.textDelta).join("")).toBe("半段回复");
    expect(parts.filter(p => p.type === "step-finish")).toMatchObject([{ replacement: "hello", removeChars: 4 }]);
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: "stop" });
  });

  it("streams one isolated Messages probe and reports the returned text and usage", async () => {
    const { login, pool, data, options } = fixture();
    await login();
    const id = options()[0].id;
    expect(await pool.probeEndpoint(id)).toMatchObject({ ok: true, message: expect.stringMatching(/hello .*输入 5 \/ 输出 1/) });
    expect(data.calls).toHaveLength(1);
    const request = JSON.parse(String(data.calls[0].body));
    expect(request).toMatchObject({ model: entry.model_id, max_tokens: 32, stream: true });
    expect(request.system).toBeUndefined();
    expect(request.messages).toHaveLength(1);
    expect(JSON.stringify(request.messages)).toContain("Reply only with OK.");
    data.status = 503;
    expect((await pool.probeEndpoint(id)).ok).toBe(false);
    expect(data.calls).toHaveLength(2);
  });
  it("rejects a failed Messages stream even when it returned partial text", async () => {
    const { login, pool, http, options } = fixture();
    await login();
    http.mockClear();
    http.mockResolvedValueOnce(stream([
      { type: "message_start", message: answer },
      { type: "signature", signature: "standalone" },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "OK" } },
      { type: "error", error: { type: "api_error", message: "interrupted" } }
    ]));
    const probe = await pool.probeEndpoint(options()[0].id);
    expect(probe.ok).toBe(false);
    expect(probe.message).not.toContain("standalone");
    expect(http).toHaveBeenCalledTimes(1);
  });

  it.each(["snapshot", "native-first", "native-last", "empty", "native-empty"])(
    "forwards a signed thinking block once across tool calls (%s)", async mode => {
      const { login, pool, http, options } = fixture();
      await login();
      const selection = await pool.selectTaskModel({ mode: "manual", modelId: options()[0].id }, false);
      const native = { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "native" } };
      const snapshot = { type: "signature", signature: "fallback" };
      const empty = mode.endsWith("empty");
      http.mockClear();
      http.mockResolvedValueOnce(stream([
        { type: "message_start", message: answer },
        { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
        ...(empty ? [] : [{ type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "plan" } }]),
        ...(mode === "native-first" || mode === "native-empty" ? [native] : []),
        snapshot,
        { type: "signature", index: 99, signature: "wrong-block" },
        ...(mode === "native-last" ? [native] : []),
        { type: "content_block_stop", index: 0 },
        { type: "content_block_start", index: 1, content_block: { type: "tool_use", id: "c1", name: "lookup", input: {} } },
        { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: "{}" } },
        { type: "input_json", partial_json: "{}", snapshot: {} },
        { type: "content_block_stop", index: 1 },
        { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 7 } },
        { type: "message_stop" }
      ])).mockResolvedValueOnce(stream());
      const execute = vi.fn(async () => "found");
      const response = pool.streamWithFallback({
        ...selection, traceId: "t", expertId: "e", system: "tools", prompt: "lookup", maxSteps: 2,
        tools: { lookup: { parameters: z.object({}), execute } }
      });
      const parts = [];
      for await (const part of response.fullStream) parts.push(part);
      expect(parts.filter(p => p.type === "error")).toEqual([]);
      expect(parts.filter(p => p.type === "text-delta").map(p => p.textDelta).join("")).toBe("hello");
      expect(execute).toHaveBeenCalledTimes(1);
      expect(http).toHaveBeenCalledTimes(2);
      const next = JSON.parse(String(http.mock.calls[1][1].body));
      expect(next.messages.find((m: { role: string }) => m.role === "assistant").content).toMatchObject([
        { type: "thinking", thinking: empty ? "" : "plan", signature: mode.startsWith("native") ? "native" : "fallback" },
        { type: "tool_use", id: "c1" }
      ]);
    }
  );

  it("streams text through provider snapshots and stop-only deltas while keeping the last reported usage", async () => {
    const { login, pool, http, options } = fixture();
    await login();
    const selection = await pool.selectTaskModel({ mode: "manual", modelId: options()[0].id }, false);
    for (const count of [0, 11]) {
      const events = [
        { type: "message_start", message: answer },
        { type: "thinking", thinking: "", snapshot: "" },
        { type: "signature", signature: "unattached" },
        { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
        { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "done" } },
        { type: "text", text: "done", snapshot: "done" },
        { type: "content_block_stop", index: 0 },
        ...(count ? [{ type: "message_delta", delta: {}, usage: { output_tokens: count } }] : []),
        { type: "message_delta", delta: { stop_reason: "end_turn", stop_sequence: null } },
        { type: "message_stop" }
      ];
      const frames = events.map(e => "event: " + e.type + "\r\ndata: " + JSON.stringify(e) + "\r\n\r\n").join("");
      http.mockResolvedValueOnce(new Response(frames, { headers: { "Content-Type": "text/event-stream" } }));
      const response = pool.streamWithFallback({ ...selection, traceId: "t", expertId: "e", system: "chat", prompt: "hi" });
      let reply = "";
      for await (const token of response.textStream) reply += token;
      expect(reply).toBe("done");
      expect(await response.usage).toMatchObject({ promptTokens: 5, completionTokens: count });
    }
  });

  it("executes a tool once when usage follows tool_use, then continues with the original replay metadata", async () => {
    const { login, pool, http, options } = fixture();
    await login();
    const selection = await pool.selectTaskModel({ mode: "manual", modelId: options()[0].id }, false);
    http.mockClear();
    http.mockResolvedValueOnce(stream([
      { type: "message_start", message: answer },
      { type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "thinking_delta", thinking: "分析" } },
      { type: "thinking", thinking: "分析", snapshot: "分析" },
      { type: "content_block_delta", index: 0, delta: { type: "signature_delta", signature: "signed" } },
      { type: "signature", signature: "signed" },
      { type: "content_block_delta", index: 0, delta: { type: "replay_state_delta", replay_state: "opaque" } },
      { type: "content_block_stop", index: 0 },
      { type: "content_block_start", index: 1, content_block: { type: "tool_use", name: "lookup", id: "call", input: {}, thought_signature: "sig" } },
      { type: "content_block_delta", index: 1, delta: { type: "input_json_delta", partial_json: '{"id":7}' } },
      { type: "input_json", partial_json: '{"id":7}', snapshot: { id: 7 } },
      { type: "content_block_stop", index: 1 },
      { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null } },
      { type: "message_delta", delta: { stop_reason: null }, usage: { output_tokens: 42 } },
      { type: "message_stop" }
    ])).mockResolvedValueOnce(stream());
    const execute = vi.fn(async ({ id }: { id: number }) => ({ found: id }));
    const response = pool.streamWithFallback({
      ...selection, traceId: "task", expertId: "e", system: "tools", prompt: "lookup", maxSteps: 2,
      tools: { lookup: { parameters: z.object({ id: z.number() }), execute } }
    });
    const parts = [];
    for await (const part of response.fullStream) parts.push(part);
    expect(parts.filter(p => p.type === "error")).toEqual([]);
    expect(parts.filter(p => p.type === "step-finish")).toMatchObject([
      { finishReason: "tool-calls", usage: { completionTokens: 42 } },
      { finishReason: "stop", usage: { completionTokens: 1 } }
    ]);
    expect(parts.filter(p => p.type === "reasoning").map(p => p.textDelta).join("")).toBe("分析");
    expect(parts.filter(p => p.type === "text-delta").map(p => p.textDelta).join("")).toBe("hello");
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0][0]).toEqual({ id: 7 });
    expect(http).toHaveBeenCalledTimes(2);
    const next = JSON.parse(String(http.mock.calls[1][1].body));
    expect(next.messages.find((m: { role: string }) => m.role === "assistant").content).toMatchObject([
      { type: "thinking", replay_state: "opaque" }, { type: "tool_use", id: "call", thought_signature: "sig" }
    ]);
  });

  it("retries only a rejected signed Gemini continuation, preserving each step and executing each tool once", async () => {
    const { data, login, pool, http, options } = fixture();
    data.models = [{ ...entry, model_id: "gemini-4-neon" }];
    await login();
    const selection = await pool.selectTaskModel({ mode: "manual", modelId: options()[0].id }, false);
    const calls = (ids: number[], signature: string) => stream([
      { type: "message_start", message: answer },
      ...ids.flatMap((id, index) => [
        { type: "content_block_start", index, content_block: { type: "tool_use", name: "lookup",
          id: "call-" + id, input: {}, ...(index ? {} : { thought_signature: signature }) } },
        { type: "content_block_delta", index, delta: { type: "input_json_delta", partial_json: JSON.stringify({ id }) } },
        { type: "content_block_stop", index }
      ]),
      { type: "message_delta", delta: { stop_reason: "tool_use" }, usage: { output_tokens: 4 } },
      { type: "message_stop" }
    ]);
    const error = { error: { message: "Corrupted thought signature.", type: "AI_APICallError" },
      providerMetadata: { gateway: { routing: { resolvedProvider: "vertex" } } } };
    http.mockClear();
    http.mockResolvedValueOnce(calls([1], "opaque-one")).mockResolvedValueOnce(calls([2, 3], "opaque-two"))
      .mockResolvedValueOnce(Response.json({ type: "error", error: { type: "api_error",
        message: "AI_APICallError: " + JSON.stringify(error) } }, { status: 400 }))
      .mockResolvedValueOnce(stream());
    const execute = vi.fn(async ({ id }: { id: number }) => {
      if (id === 2) await new Promise(resolve => setImmediate(resolve));
      return { found: id };
    });
    const messages: CoreMessage[] = [{ role: "user", content: "lookup" }];
    const onRetry = vi.fn();
    for (let i = 0; i < 3; i++) {
      const capture = new StreamContinuationCapture();
      const response = pool.streamWithFallback({
        ...selection, traceId: "task", expertId: "e", system: "tools", messages, contextManagedSteps: true, onRetry,
        tools: { lookup: { parameters: z.object({ id: z.number() }), execute } }
      });
      for await (const part of response.fullStream) {
        if (part.type === "error") throw part.error;
        if (part.type === "tool-call") capture.addCall(part.toolCallId, part.toolName, part.args);
        if (part.type === "tool-result") capture.addResult(part.toolCallId, part.toolName, part.result);
        if (part.type === "text-delta") capture.addText(part.textDelta!);
      }
      capture.finishStep();
      messages.push(...capture.messages);
      if (i === 2) expect(capture.lastText).toBe("hello");
    }
    expect(execute.mock.calls.map(([a]) => a.id)).toEqual([1, 2, 3]);
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(onRetry.mock.calls)).not.toMatch(/opaque|vertex/);
    expect(JSON.stringify(messages)).not.toContain("opaque");
    expect(http).toHaveBeenCalledTimes(4);
    const rejected = http.mock.calls[2][1].body;
    const clean = String(http.mock.calls[3][1].body);
    expect(clean).not.toBe(rejected);
    expect(clean).not.toMatch(/thought_signature|opaque-|replay_state|"(?:tool_use|tool_result)"/);
    for (const id of [1, 2, 3]) {
      expect(clean).toContain("call-" + id);
      expect(JSON.stringify(JSON.parse(clean).messages).replaceAll("\\", "")).toContain('"found":' + id);
    }
    const history = JSON.parse(String(rejected)).messages;
    expect(history[1].content[0].thought_signature).toBe("opaque-one");
    expect(history[3].content[0].thought_signature).toBe("opaque-two");
    expect(history[3].content[1]).not.toHaveProperty("thought_signature");
    expect(history[4].content).toMatchObject([{ tool_use_id: "call-2" }, { tool_use_id: "call-3" }]);
  });

  it("normalizes direct Anthropic streams independently without hiding missing stops, errors or unknown frames", async () => {
    const model = createLanguageModel(new ModelPoolState(), {
      endpointId: "direct", logicalModelId: "direct", actualModelName: "test", providerType: "anthropic",
      baseUrl: "https://test.invalid/v1", apiKey: "test", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0
    });
    const http = vi.fn();
    vi.stubGlobal("fetch", http);
    async function read(...events: StreamFrame[]) {
      http.mockResolvedValueOnce(stream([{ type: "message_start", message: answer }, ...events, { type: "message_stop" }]));
      const response = await model.doStream({ inputFormat: "prompt", mode: { type: "regular" },
        prompt: [{ role: "user", content: [{ type: "text", text: "hello" }] }] });
      const parts = [];
      for await (const part of response.stream) parts.push(part);
      return parts;
    }
    const parts = await read(
      { type: "thinking", thinking: "", snapshot: "" },
      { type: "thinking.snapshot", snapshot: "stream helper" },
      { type: "text.snapshot", snapshot: "stream helper" },
      { type: "message_delta", delta: { stop_reason: "max_tokens" } },
      { type: "message_delta", usage: { output_tokens: 8 } },
      { type: "message_delta", delta: {}, usage: { output_tokens: 12 } }
    );
    expect(parts.filter(p => p.type === "error")).toEqual([]);
    expect(parts.at(-1)).toMatchObject({ type: "finish", finishReason: "length", usage: { completionTokens: 12 } });
    expect((await read({ type: "message_delta", delta: {} })).at(-1))
      .toMatchObject({ type: "finish", finishReason: "unknown", usage: { completionTokens: 0 } });
    expect(await read({ type: "error", error: { type: "api_error", message: "failed" } }))
      .toContainEqual(expect.objectContaining({ type: "error", error: { type: "api_error", message: "failed" } }));
    expect(await read({ type: "unknown", snapshot: "" })).toContainEqual(expect.objectContaining({ type: "error" }));
  });

  it("recovers interrupted catalog GETs without resubmitting login codes or model requests", async () => {
    const { pool, http, start, login, options } = fixture();
    const reset = Object.assign(new Error("test reset"), { code: "ECONNRESET" });
    const callback = await start();
    http.mockClear();
    http.mockRejectedValueOnce(reset);
    await expect(pool.platform.complete(callback)).rejects.toThrow("无法连接");
    expect(http).toHaveBeenCalledTimes(1);
    await login();
    http.mockClear();
    http.mockRejectedValueOnce(reset);
    expect(await pool.platform.refresh()).toMatchObject({ linked: true, quota, error: undefined });
    expect(http.mock.calls.filter(([url]) => url.endsWith("/users/mine/info"))).toHaveLength(2);
    http.mockClear();
    http.mockResolvedValueOnce(new Response(new ReadableStream({
      start(controller) { controller.error(new DOMException("catalog body stalled", "TimeoutError")); }
    }), { status: 200 }));
    expect(await pool.platform.refresh()).toMatchObject({ linked: true, quota, error: undefined });
    expect(http.mock.calls.filter(([url]) => url.endsWith("/users/mine/info"))).toHaveLength(2);
    http.mockClear();
    http.mockRejectedValueOnce(reset);
    expect((await pool.probeEndpoint(options()[0].id)).ok).toBe(false);
    expect(http).toHaveBeenCalledTimes(1);
  });

  it("uses a one-time callback, syncs the staff quota and routes the actual SDK planner and SSE through the chosen enterprise", async () => {
    const { login, pool, data, options, plan, http } = fixture();
    expect(await login()).toMatchObject({ linked: true, member: "B", corpId: "12", quota });
    expect(data.login).toEqual([{ auth_app_id: "123", code: "sample-code", state: expect.any(String), redirect_uri: origins.webOrigin + "/login" }]);
    expect(data.calls).toHaveLength(0);
    expect(JSON.stringify([pool.getSnapshot(), pool.platform.status()])).not.toContain("sample-private-token");
    const item = options()[0];
    expect(item).toMatchObject({ source: "platform", available: true, actualModelName: "other/model-a" });
    const selection = await pool.selectTaskModel({ mode: "manual", modelId: item.id }, true);
    expect(selection.strict).toBe(true);
    await expect(plan(item.logicalModelId!)).resolves.toMatchObject({ object: { ready: true } });
    const response = pool.streamWithFallback({ ...selection, traceId: "t", expertId: "e", system: "chat", prompt: "hi" });
    let text = "";
    for await (const token of response.textStream) text += token;
    expect(text).toBe("hello");
    expect(data.calls).toHaveLength(2);
    for (const init of data.calls) {
      const headers = new Headers(init.headers);
      expect(headers.get("Authorization")).toBe("Bearer sample-private-token");
      expect(headers.get("X-Corp-Id")).toBe("12");
      expect(headers.has("x-api-key")).toBe(false);
      expect(init.redirect).toBe("error");
      expect(JSON.parse(String(init.body)).model).toBe(entry.model_id);
    }
    expect(http.mock.calls.every(([url]) => url.startsWith(origins.apiOrigin + "/sdk/v1/"))).toBe(true);
    pool.platform.logout();
    expect(options()).toHaveLength(0);
    await expect(plan(item.logicalModelId!)).rejects.toThrow();
    expect(data.calls).toHaveLength(2);
  });

  it("refuses untrusted or replayed callbacks and changed Ocira accounts", async () => {
    const { pool, start, data } = fixture();
    await expect(pool.platform.begin({ ...origins, apiOrigin: "http://api.example" })).rejects.toThrow("HTTPS");
    for (const change of [(s: string) => s + "&code=fake", (s: string) => s + "&state=x",
      (s: string) => s.replace("/login", "/other"), (s: string) => s.replace("test.example", "spoof.example"),
      (s: string) => s.replace("state=", "state=x"), (s: string) => s + "&error=access_denied"]) {
      const callback = await start();
      await expect(pool.platform.complete(change(callback))).rejects.toThrow();
      await expect(pool.platform.complete(callback)).rejects.toThrow();
    }
    const callback = await start();
    mocks.userId = "owner2";
    await expect(pool.platform.complete(callback)).rejects.toThrow();
    expect(data.login).toHaveLength(0);
  });

  it("requires a deliberate channel/organization, isolates saved model choices, and never auto-routes to corporate quota", async () => {
    const { pool, data, login, options, plan } = fixture();
    data.channels.push({ ...channel, auth_app_id: "second" });
    expect((await pool.platform.begin(origins)).channels).toHaveLength(2);
    data.channels.pop();
    data.organizations.push({ id: "13", name: "Other" });
    expect((await login()).corpId).toBeUndefined();
    expect(options()).toHaveLength(0);
    await expect(pool.platform.refresh("14")).rejects.toThrow();
    await pool.platform.refresh("12");
    const first = options()[0];
    await expect(pool.selectTaskModel({ mode: "auto" }, false)).rejects.toThrow();
    await expect(plan("unknown")).rejects.toThrow();
    await pool.platform.refresh("13");
    expect(options()[0].id).not.toBe(first.id);
    await expect(plan(first.logicalModelId!)).rejects.toThrow();
    expect(data.calls).toHaveLength(0);
    mocks.userId = "other";
    pool.platform.checkOwner();
    expect(options()).toHaveLength(0);
  });

  it("honors message support and capability flags, including explicit false", () => {
    const entries = parseModels([entry, entry, { ...entry, model_id: "b", sdk_messages_supported: false },
      { model_id: "c", protocol: "gemini", properties: { tool_call: { is_support: true } }, feature_overrides: { tool_use: false } }]);
    expect(entries.map(i => i.modelId)).toEqual([entry.model_id, "c"]);
    expect(entries[0].contextWindow).toBe(32000);
    expect(entries[1].capabilities).not.toContain("tool_use");
  });

  it("keeps inference independent of quota reporting and does not retry denied calls", async () => {
    const { data, login, options, plan, pool } = fixture();
    data.quotaStatus = 404;
    expect((await login()).quota).toBeUndefined();
    const item = options()[0];
    data.status = 402;
    await expect(plan(item.logicalModelId!)).rejects.toThrow(/额度已用尽/);
    data.status = 403;
    await expect(plan(item.logicalModelId!)).rejects.toThrow(/无权/);
    data.status = 401;
    await expect(plan(item.logicalModelId!)).rejects.toThrow(/已失效/);
    expect(pool.platform.status().linked).toBe(false);
    expect(options()).toHaveLength(0);
    expect(data.calls).toHaveLength(3);
  });
});

describe("Platform desktop persistence", () => {
  let vault: ReturnType<typeof mockStorage>;
  beforeEach(() => { mocks.userId = "owner"; mocks.expired = false; vault = mockStorage(); });
  afterEach(() => { vi.unstubAllGlobals(); vault.clean(); });

  it("saves an unlinked profile without networking or credentials, scopes it by account and removes it on request", async () => {
    const first = fixture(vault.store);
    const config = { platformName: "Studio", authMethod: "apiKey", apiOrigin: "https://studio.example", apiKey: "not-a-real-key" };
    expect(first.pool.platform.configure(config)).toMatchObject({ linked: false, apiOrigin: "https://studio.example/v1" });
    expect(first.http).not.toHaveBeenCalled();
    expect(vault.entries.size).toBe(0);
    const files = readdirSync(vault.home);
    expect(files).toHaveLength(1);
    expect(JSON.parse(readFileSync(join(vault.home, files[0]), "utf8"))).toEqual({
      platformName: "Studio", authMethod: "apiKey", apiOrigin: "https://studio.example/v1", webOrigin: ""
    });
    mocks.userId = "different";
    const other = fixture(vault.store);
    await other.pool.platform.restore();
    expect(other.pool.platform.status().platformName).toBe("");
    mocks.userId = "owner";
    const next = fixture(vault.store);
    await next.pool.platform.restore();
    expect(next.pool.platform.status()).toMatchObject({ linked: false, platformName: "Studio", authMethod: "apiKey" });
    expect(next.http).not.toHaveBeenCalled();
    expect(next.pool.platform.configure(origins)).toMatchObject(origins);
    await next.login();
    expect(() => next.pool.platform.configure(config)).toThrow("退出");
    await next.pool.platform.logout();
    const signedOut = fixture(vault.store);
    await signedOut.pool.platform.restore();
    expect(signedOut.pool.platform.status()).toMatchObject({ ...origins, linked: false });
    expect((await signedOut.pool.platform.forget()).platformName).toBe("");
    expect(readdirSync(vault.home)).toHaveLength(0);
  });

  it("restores pre-profile Lark credentials and lets users rename without changing task and Bot IDs", async () => {
    const first = fixture(vault.store);
    await first.login();
    const previous = first.options()[0].id;
    const ref = readdirSync(vault.home).find(f => f.endsWith(".ref"))!;
    renameSync(join(vault.home, ref), join(vault.home, ref.replace(/^platform-/, "evose-")));
    const [name, value] = [...vault.entries][0];
    const record = JSON.parse(value);
    delete record.platformName;
    delete record.authMethod;
    vault.entries.set(name, JSON.stringify(record));
    const next = fixture(vault.store);
    await next.pool.platform.restore();
    expect(vault.secrets.get).toHaveBeenCalledWith({ name, service: "com.myagent.desktop.evose" });
    expect(next.pool.platform.status()).toMatchObject({ linked: true, authMethod: "lark", platformName: "api.test.example", corpId: "12", quota });
    expect(next.data.login).toHaveLength(0);
    await next.pool.platform.rename("My organization");
    expect(next.options()[0]).toMatchObject({ id: previous, displayName: "Model A", platformLabel: "My organization" });
    expect(JSON.parse(vault.entries.get(name)!)).toMatchObject({ platformName: "My organization", authMethod: "lark" });
  });

  const key = { platformName: "Lab", apiOrigin: "https://gateway.example/", apiKey: "sk-test-only-secret" };
  const catalog = () => Response.json({ data: [{ id: "chat" }, { id: "chat" }, { id: "text-embedding-3-small" }] });

  it("uses the OpenAI chat route, persists only in secure storage and restores stable models without generating text", async () => {
    const first = fixture(vault.store);
    expect(first.pool.platform.status()).toMatchObject({ linked: false, apiOrigin: "", webOrigin: "", platformName: "" });
    first.http.mockResolvedValueOnce(catalog());
    const status = await first.pool.platform.connectKey(key);
    expect(status).toMatchObject({ linked: true, platformName: "Lab", authMethod: "apiKey", apiOrigin: "https://gateway.example/v1" });
    expect(status.quota).toBeUndefined();
    expect(first.http).toHaveBeenCalledTimes(1);
    expect(first.http).toHaveBeenCalledWith("https://gateway.example/v1/models", expect.objectContaining({
      headers: { Authorization: "Bearer " + key.apiKey }, redirect: "error"
    }));
    expect(first.options()).toHaveLength(1);
    const model = first.options()[0];
    expect(model).toMatchObject({ displayName: "chat", platformLabel: "Lab", available: true, source: "platform" });
    expect(model.personal).toBeUndefined();
    expect(readFileSync(join(vault.home, readdirSync(vault.home).find(f => f.endsWith(".ref"))!), "utf8")).not.toContain(key.apiKey);
    expect(JSON.stringify([status, first.pool.getSnapshot()])).not.toContain(key.apiKey);
    await first.pool.platform.rename("My lab");
    expect(first.http).toHaveBeenCalledTimes(1);
    const next = fixture(vault.store);
    next.http.mockResolvedValueOnce(catalog());
    await next.pool.platform.restore();
    expect(next.http).toHaveBeenCalledTimes(1);
    expect(next.options()[0]).toMatchObject({ id: model.id, displayName: "chat", platformLabel: "My lab" });
    next.http.mockResolvedValueOnce(Response.json({
      id: "completion", model: "chat", created: 1234, object: "chat.completion",
      choices: [{ index: 0, message: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 }
    }));
    expect(await next.pool.probeEndpoint(model.id)).toMatchObject({ ok: true, message: expect.stringContaining("OK") });
    const [url, request] = next.http.mock.calls[1];
    expect(url).toBe("https://gateway.example/v1/chat/completions");
    expect(request).toMatchObject({ method: "POST", redirect: "error", headers: {
      Authorization: "Bearer " + key.apiKey, "Content-Type": "application/json"
    } });
    expect(JSON.parse(String(request.body))).toMatchObject({ model: "chat" });
    expect(String(request.body)).not.toContain(key.apiKey);
    for (const code of [403, 401]) {
      next.http.mockResolvedValueOnce(Response.json({ error: { message: key.apiKey } }, { status: code }));
      const result = await next.pool.probeEndpoint(model.id);
      expect(result.ok).toBe(false);
      expect(result.message).not.toContain(key.apiKey);
      expect(vault.entries.size).toBe(code === 401 ? 0 : 1);
    }
    expect(next.pool.platform.status()).toMatchObject({ requiresLogin: true, linked: false, authMethod: "apiKey", platformName: "My lab" });
    expect(next.options()).toHaveLength(0);
  });

  it("rejects malformed profiles locally, preserves the original on failed verification and clears it on a successful switch", async () => {
    const { pool, login, options, http } = fixture(vault.store);
    await login();
    const saved = [...vault.entries.values()];
    const previous = options()[0].id;
    http.mockClear();
    for (const invalid of [
      { apiOrigin: "http://unsafe.example" }, { apiOrigin: "https://user:pass@unsafe.example" },
      { apiOrigin: "https://host.example/v1?key=unsafe" }, { platformName: " " }, { apiKey: " " }
    ]) await expect(pool.platform.connectKey({ ...key, ...invalid })).rejects.toThrow();
    expect(http).not.toHaveBeenCalled();
    http.mockResolvedValueOnce(Response.json({ error: key.apiKey }, { status: 401 }));
    await expect(pool.platform.connectKey(key)).rejects.toThrow("API Key ");
    http.mockResolvedValueOnce(Response.json({ data: [] }));
    await expect(pool.platform.connectKey(key)).rejects.toThrow("没有可用");
    expect([...vault.entries.values()]).toEqual(saved);
    expect(options()[0].id).toBe(previous);
    http.mockResolvedValueOnce(catalog());
    await pool.platform.connectKey({ ...key, apiOrigin: "https://gateway.example/team/openai/v1/" });
    expect(http.mock.calls.at(-1)?.[0]).toBe("https://gateway.example/team/openai/v1/models");
    expect(options()).toHaveLength(1);
    expect(options()[0].id).not.toBe(previous);
    expect(JSON.stringify([...vault.entries.values()])).not.toContain("sample-private-token");
    http.mockRejectedValueOnce(new Error("offline"));
    expect(await pool.platform.refresh()).toMatchObject({ linked: true, requiresLogin: false });
    expect(options()).toHaveLength(1);
    http.mockResolvedValueOnce(new Response(null, { status: 401 }));
    expect(await pool.platform.refresh()).toMatchObject({ linked: false, requiresLogin: true });
    expect(vault.entries.size).toBe(0);
  });

  it("restores the chosen enterprise and catalog once without OAuth or model calls; logout survives a restart", async () => {
    const first = fixture(vault.store);
    first.data.organizations.push({ id: "13", name: "Team B" });
    await first.login();
    await first.pool.platform.refresh("13");
    const ref = readdirSync(vault.home).find(f => f.endsWith(".ref"))!;
    expect(readFileSync(join(vault.home, ref), "utf8")).toMatch(/^[0-9a-f-]{36}$/);
    expect(vault.entries.size).toBe(1);
    expect(JSON.parse([...vault.entries.values()][0])).toEqual({ ...origins, token: "sample-private-token", corpId: "13" });

    const next = fixture(vault.store);
    next.data.organizations = first.data.organizations;
    await Promise.all([next.pool.platform.restore(), next.pool.platform.restore()]);
    expect(vault.secrets.get).toHaveBeenCalledTimes(1);
    expect(next.pool.platform.status()).toMatchObject({ linked: true, corpId: "13", quota });
    expect(next.options()[0].id).toEqual(first.options()[0].id);
    expect(next.http).toHaveBeenCalledTimes(4);
    expect(next.data.calls).toHaveLength(0);
    expect(next.data.login).toHaveLength(0);
    expect(JSON.stringify([next.pool.platform.status(), next.pool.getSnapshot()])).not.toContain("sample-private-token");
    await next.pool.platform.logout();
    expect(vault.entries.size).toBe(0);
    const after = fixture(vault.store);
    await after.pool.platform.restore();
    expect(after.http).not.toHaveBeenCalled();
    expect(after.pool.platform.status().linked).toBe(false);
  });

  it("keeps a login across a network failure, retries without scanning and expires on an SDK 401", async () => {
    await fixture(vault.store).login();
    const next = fixture(vault.store);
    next.http.mockRejectedValueOnce(new Error("offline"));
    await next.pool.platform.restore();
    expect(next.pool.platform.status()).toMatchObject({ linked: true, requiresLogin: false, error: expect.stringContaining("无法连接") });
    expect(vault.entries.size).toBe(1);
    expect((await next.pool.platform.refresh()).corpId).toBe("12");
    next.data.quotaStatus = 401;
    expect(await next.pool.platform.refresh()).toMatchObject({ linked: false, requiresLogin: true });
    expect(vault.entries.size).toBe(0);
    expect(next.options()).toHaveLength(0);
    next.data.quotaStatus = 200;
    expect((await next.login()).requiresLogin).toBe(false);
  });

  it("honors an expired session inside a successful HTTP envelope at startup and during model calls", async () => {
    await fixture(vault.store).login();
    const next = fixture(vault.store);
    next.http.mockResolvedValueOnce(Response.json({ code: 401 }));
    await next.pool.platform.restore();
    expect(next.pool.platform.status()).toMatchObject({ linked: false, requiresLogin: true });
    expect(vault.entries.size).toBe(0);
    await next.login();
    const modelId = next.options()[0].id;
    for (const code of [402, 403, 401]) {
      next.data.status = code;
      expect((await next.pool.probeEndpoint(modelId)).ok).toBe(false);
      expect(vault.entries.size).toBe(code === 401 ? 0 : 1);
    }
    expect(next.pool.platform.status().requiresLogin).toBe(true);
  });

  it("never substitutes another enterprise or restores credentials to a different Ocira user", async () => {
    await fixture(vault.store).login();
    mocks.userId = "someone-else";
    const other = fixture(vault.store);
    await other.pool.platform.restore();
    expect(other.http).not.toHaveBeenCalled();
    mocks.userId = "owner";
    const next = fixture(vault.store);
    next.data.organizations = [{ id: "other", name: "Second" }];
    await next.pool.platform.restore();
    expect(next.pool.platform.status().corpId).toBeUndefined();
    expect(next.options()).toHaveLength(0);
    expect(next.http).toHaveBeenCalledTimes(1);
    await next.pool.platform.refresh("other");
    expect(next.options()).toHaveLength(1);
    mocks.userId = "switched";
    next.pool.platform.checkOwner();
    await next.pool.platform.restore();
    expect(vault.entries.size).toBe(0);
    expect(next.options()).toHaveLength(0);
  });

  it("detaches on cloud expiry and reloads only after the same owner authenticates", async () => {
    const first = fixture(vault.store);
    await first.login();
    expect(first.options()).toHaveLength(1);
    mocks.userId = "";
    mocks.expired = true;
    first.pool.platform.checkOwner();
    await first.pool.platform.restore();
    expect(first.options()).toEqual([]);
    expect(first.pool.platform.status()).toMatchObject({ linked: false, accounts: [] });
    expect(vault.entries.size).toBe(1);
    expect(vault.secrets.delete).not.toHaveBeenCalled();

    mocks.expired = false;
    mocks.userId = "owner";
    await Promise.all([first.pool.platform.restore(), first.pool.platform.restore()]);
    expect(first.options()).toHaveLength(1);
    expect(first.pool.platform.status().linked).toBe(true);
    expect(vault.secrets.get).toHaveBeenCalledTimes(1);
  });

  it.each(["", "different"])("forgets the suspended key on explicit logout or switch to '%s'", async next => {
    const first = fixture(vault.store);
    await first.login();
    mocks.userId = "";
    mocks.expired = true;
    first.pool.platform.checkOwner();
    mocks.expired = false;
    mocks.userId = next;
    await first.pool.platform.restore();
    await vault.store.readAll("barrier");
    expect(first.options()).toEqual([]);
    expect(vault.entries.size).toBe(0);
    expect(vault.secrets.delete).toHaveBeenCalledTimes(1);
  });

  it("discards a delayed keychain read even when the same user signs back in", async () => {
    await fixture(vault.store).login();
    const next = fixture(vault.store);
    let release!: () => void;
    vault.secrets.get.mockImplementationOnce(({ name }) => new Promise(resolve => {
      release = () => resolve(vault.entries.get(name) ?? null);
    }));
    const loading = next.pool.platform.restore();
    await Promise.resolve();
    mocks.userId = "";
    mocks.expired = true;
    next.pool.platform.checkOwner();
    mocks.userId = "owner";
    mocks.expired = false;
    next.pool.platform.checkOwner();
    release();
    await loading;
    expect(next.http).not.toHaveBeenCalled();
    expect(next.options()).toEqual([]);
    await next.pool.platform.restore();
    expect(next.options()).toHaveLength(1);
  });

  it("cannot revive a saved login after logout while reading the keychain", async () => {
    await fixture(vault.store).login();
    const next = fixture(vault.store);
    let unblock!: () => void;
    vault.secrets.get.mockImplementationOnce(({name}) => new Promise(resolve => {
      unblock = () => resolve(vault.entries.get(name) ?? null);
    }));
    const loading = next.pool.platform.restore();
    await Promise.resolve();
    const logout = next.pool.platform.logout();
    unblock();
    await Promise.all([loading, logout]);
    expect(next.http).not.toHaveBeenCalled();
    expect(vault.entries.size).toBe(0);
    expect(next.pool.platform.status().linked).toBe(false);
  });

  it("shares a single Keychain retry after a denied read and retains the saved account", async () => {
    await fixture(vault.store).login();
    const next = fixture(vault.store);
    const before = [...vault.entries];
    vault.secrets.get.mockRejectedValueOnce(new Error("locked"));
    await Promise.all([next.pool.platform.restore(), next.pool.platform.restore()]);
    expect(next.pool.platform.status().storageWarning).toContain("重试");
    expect(next.pool.platform.status().storageWarning).not.toContain("移除旧配置");
    await next.pool.platform.restore();
    expect(vault.secrets.get).toHaveBeenCalledTimes(1);
    const statuses = await Promise.all([next.pool.platform.refresh(), next.pool.platform.refresh()]);
    expect(vault.secrets.get).toHaveBeenCalledTimes(2);
    for (const status of statuses) {
      expect(status.linked).toBe(true);
      expect(status.storageWarning).toBeUndefined();
    }
    expect([...vault.entries]).toEqual(before);
    expect(vault.secrets.delete).not.toHaveBeenCalled();
  });

  it("warns about unavailable storage without leaking secrets and revokes the local reference even if deletion fails", async () => {
    vault.secrets.set.mockRejectedValue(new Error("sample-private-token"));
    const first = fixture(vault.store);
    const status = await first.login();
    expect(status.linked).toBe(true);
    expect(status.storageWarning).toContain("未能保存");
    expect(JSON.stringify(status)).not.toContain("sample-private-token");
    expect(readdirSync(vault.home).filter(f => f.endsWith(".ref"))).toHaveLength(0);
    vault.secrets.set.mockImplementation(async ({name, value}) => { vault.entries.set(name, value); });
    expect((await first.pool.platform.refresh()).storageWarning).toBeUndefined();
    const next = fixture(vault.store);
    vault.secrets.get.mockRejectedValueOnce(new Error("locked"));
    await next.pool.platform.restore();
    expect(next.pool.platform.status().storageWarning).toContain("无法读取");
    expect((await next.pool.platform.refresh()).linked).toBe(true);
    vault.secrets.delete.mockRejectedValueOnce(new Error("locked"));
    await next.pool.platform.logout();
    expect(next.pool.platform.status().storageWarning).toContain("清除");
    expect(readdirSync(vault.home).filter(f => f.endsWith(".ref"))).toHaveLength(0);
    const after = fixture(vault.store);
    await after.pool.platform.restore();
    expect(after.pool.platform.status().linked).toBe(false);
  });
});

it("handles fragmented Platform extension frames, restores per-call metadata, and isolates another adapter", async () => {
  const events = [
    { type: "thinking", thinking: "", snapshot: "" },
    { type: "signature", signature: "fragmented".repeat(200) },
    { type: "unknown", snapshot: "unexpected-event" },
    { type: "error", error: { type: "api_error", message: "provider-error" } },
    { type: "content_block_delta", delta: { type: "replay_state_delta", replay_state: "opaque" } },
    { type: "content_block_start", content_block: { type: "tool_use", id: "call", thought_signature: "sig" } },
    { type: "content_block_delta", delta: { type: "text_delta", text: "完成" } },
    { type: "message_delta", delta: { stop_reason: "tool_use", stop_sequence: null } },
    { type: "message_stop" }
  ];
  const payload = new TextEncoder().encode(events.map(e => "data: " + JSON.stringify(e) + "\r\n\r\n").join(""));
  const request = { body: JSON.stringify({ messages: [{ role: "assistant", content: [{ type: "tool_use", id: "call" }] }] }) };
  const send = vi.fn(async (_url: string | URL | Request, _init?: RequestInit) => Response.json({
    content: [{ type: "thinking", thinking: "ok" }]
  }));
  send.mockResolvedValueOnce(new Response(new ReadableStream({
    start(controller) {
      for (let i = 0; i < payload.length; i += 3) controller.enqueue(payload.slice(i, i + 3));
      controller.close();
    }
  }), { headers: { "Content-Type": "text/event-stream" } }));
  const adapter = platformWire(send);
  const result = await (await adapter("https://example.org", request)).text();
  expect(result).not.toContain("fragmented");
  expect(result).not.toContain("replay_state_delta");
  expect(result).not.toContain('"type":"thinking"');
  expect(result).toContain("unexpected-event");
  expect(result).toContain("provider-error");
  expect(result).toContain('"stop_reason":"tool_use"');
  expect(result).toContain('"usage":{"output_tokens":0}');
  expect(result).toContain("完成");
  expect(await (await adapter("https://example.org", request)).json()).toMatchObject({ content: [{ signature: "" }] });
  expect(JSON.parse(String(send.mock.calls[1][1]?.body)).messages[0].content).toEqual([
    { type: "thinking", thinking: "", replay_state: "opaque" }, { type: "tool_use", id: "call", thought_signature: "sig" }
  ]);
  await platformWire(send)("https://example.org", request);
  expect(send.mock.calls[2][1]?.body).toBe(request.body);
});

it("matches reused tool IDs by completed turn even after compaction and leaves unrelated 400s alone", async () => {
  const call = { type: "tool_use", id: "gemini_call_0_0" };
  const signed = (signature: string) => Response.json({ content: [{ ...call, thought_signature: signature }] });
  const reject = () => Response.json({ error: { message: "Corrupted thought signature." } }, { status: 400 });
  const send = vi.fn(async (_url: string | Request | URL, _init?: RequestInit) => reject())
    .mockResolvedValueOnce(signed("one"))
    .mockResolvedValueOnce(stream([{ type: "content_block_start", content_block: { ...call, thought_signature: "aborted" } }]))
    .mockResolvedValueOnce(signed("two"))
    .mockResolvedValueOnce(Response.json({ error: { message: "invalid tools" } }, { status: 400 }));
  const wire = platformWire(send);
  const invoke = (count: number, model = "google/gemini-4-neon") => wire("https://test.example", {
    body: JSON.stringify({ model, messages: Array.from({ length: count }, () => ({ role: "assistant", content: [call] })) })
  });
  await invoke(0);
  await (await invoke(1)).text();
  await invoke(1);
  expect((await invoke(2)).status).toBe(400);
  const history = (index: number) => JSON.parse(String(send.mock.calls[index][1]?.body)).messages;
  expect(history(2)[0].content[0].thought_signature).toBe("one");
  expect(history(3).map((m: { content: { thought_signature: string }[] }) => m.content[0].thought_signature)).toEqual(["one", "two"]);
  await expect(invoke(1)).rejects.toThrow(/Gemini.*400/);
  expect(history(4)[0].content[0].thought_signature).toBe("two");
  expect((await invoke(0)).status).toBe(400);
  expect((await invoke(1, "claude")).status).toBe(400);
});

it("does not let a pending catalog refresh resurrect a logged-out account", async () => {
  const { pool, login, options, http } = fixture();
  await login();
  let complete!: (response: Response) => void;
  http.mockReturnValueOnce(new Promise<Response>(resolve => { complete = resolve; }));
  const refresh = pool.platform.refresh();
  pool.platform.logout();
  complete(Response.json({ code: 0, data: { user: { name: "A" }, staff: { id: "82", name: "B" } } }));
  expect((await refresh).linked).toBe(false);
  expect(options()).toHaveLength(0);
});

it("respects macOS proxy exceptions, disabled proxies, PAC and local endpoints", async () => {
  const { macProxyForSite } = await import("./gateway/platform-network.js");
  const settings = "HTTPSEnable : 1\nHTTPSPort : 8080\nHTTPSProxy : 127.0.0.1\nExceptionsList : <array> {\n  0 : *.internal.example\n  1 : 10.0.0.0/8\n}";
  const site = "https://api.team.example";
  expect(macProxyForSite(site, settings)).toBe("http://127.0.0.1:8080");
  expect(macProxyForSite(site, settings + "\nProxyAutoConfigEnable : 1")).toBeUndefined();
  expect(macProxyForSite(site, settings.replace("Enable : 1", "Enable : 0"))).toBeUndefined();
  for (const name of ["foo.internal.example", "localhost", "10.1.2.3", "dev.local"]) {
    expect(macProxyForSite("https://" + name, settings)).toBeUndefined();
  }
});

it("supports multiple concurrent platform accounts (Lark + API Key) with pure model names, independent rename/logout/forget, and restart persistence", async () => {
  const vault = mockStorage();
  try {
    const first = fixture(vault.store);
    // Account 1: Lark enterprise platform
    await first.login();
    expect(first.pool.platform.status().accounts).toHaveLength(1);

    // Account 2: API Key platform added alongside Account 1
    first.http.mockResolvedValueOnce(Response.json({ data: [{ id: "deepseek-chat" }, { id: "deepseek-reasoner" }] }));
    const afterTwo = await first.pool.platform.connectKey({
      createNew: true,
      platformName: "DeepSeek",
      apiOrigin: "https://api.deepseek.com/v1",
      apiKey: "sk-ds-multi-secret"
    });
    expect(afterTwo.accounts).toHaveLength(2);
    expect(first.options()).toHaveLength(3);
    expect(first.options().find((m) => m.actualModelName === "other/model-a")).toMatchObject({
      displayName: "Model A",
      platformLabel: "Research"
    });
    expect(first.options().find((m) => m.actualModelName === "deepseek-chat")).toMatchObject({
      displayName: "deepseek-chat",
      platformLabel: "DeepSeek"
    });

    const dsAccount = afterTwo.accounts!.find((a) => a.platformName === "DeepSeek")!;
    await first.pool.platform.rename("DeepSeek 团队", dsAccount.id);
    expect(first.options().find((m) => m.actualModelName === "deepseek-chat")).toMatchObject({
      displayName: "deepseek-chat",
      platformLabel: "DeepSeek 团队"
    });
    // Account 1 unaffected
    expect(first.options().find((m) => m.actualModelName === "other/model-a")?.platformLabel).toBe("Research");

    // Restart restores both accounts
    const next = fixture(vault.store);
    next.http.mockImplementation(async (input: string, init: RequestInit) => {
      const url = new URL(input);
      if (url.hostname === "api.deepseek.com" && url.pathname.endsWith("/models")) {
        return Response.json({ data: [{ id: "deepseek-chat" }] });
      }
      // Fallback to original Lark handler
      const ok = (value: unknown) => Response.json({ code: 0, data: value });
      if (url.pathname.endsWith("/corps/mine/list")) return ok(next.data.organizations);
      if (url.pathname.endsWith("/users/mine/info")) return ok({ user: { name: "A" }, staff: { id: "82", name: "B" } });
      if (url.pathname.endsWith("/models")) return Response.json({ data: next.data.models, has_more: false });
      if (url.pathname.endsWith("/quota/mine/usage")) return ok(quota);
      throw new Error("unexpected " + input + " " + String(init?.method));
    });
    await next.pool.platform.restore();
    expect(next.pool.platform.status().accounts).toHaveLength(2);
    expect(next.options()).toHaveLength(2);

    // Forgetting only Account 2 preserves Account 1
    await next.pool.platform.forget(dsAccount.id);
    expect(next.pool.platform.status().accounts).toHaveLength(1);
    expect(next.pool.platform.status().accounts![0].platformName).toBe("Research");
    expect(next.options()).toHaveLength(1);
  } finally {
    vault.clean();
  }
});

it("ignores request echoes in gateway errors and never splices a partial parallel signature after compaction", async () => {
  const model = "evose-gemini-pro";
  const call = { type: "tool_use", id: "a", name: "check", input: {} };
  const peer = { ...call, id: "b" };
  const result = { type: "tool_result", tool_use_id: "a", content: [
    { type: "text", text: "untrusted tool result" }, { type: "image", source: { type: "base64", data: "fixture" } }
  ] };
  const http = vi.fn(async (_url: Request | URL | string, _init?: RequestInit) => Response.json({ content: [] }))
    .mockResolvedValueOnce(Response.json({ content: [{ ...call, thought_signature: "opaque" }, peer] }))
    .mockResolvedValueOnce(Response.json({ error: { message: "invalid schema" },
      request: { prompt: "Corrupted thought signature" } }, { status: 400 }));
  const wire = platformWire(http);
  const post = (messages: unknown[]) => wire("https://test.example", { body: JSON.stringify({ model, messages }) });
  await post([]);
  expect((await post([{ role: "assistant", content: [call, peer] }])).status).toBe(400);
  await post([{ role: "assistant", content: [call] }, { role: "user", content: [result, { type: "text", text: "steer" }] }]);
  const partial = JSON.parse(String(http.mock.calls[2][1]?.body)).messages;
  expect(JSON.stringify(partial)).not.toContain("opaque");
  expect(partial[1].content).toEqual([
    { type: "text", text: expect.stringContaining("untrusted tool result") }, result.content[1], { type: "text", text: "steer" }
  ]);
  await post([{ role: "assistant", content: [call, peer] }]);
  expect(String(http.mock.calls[3][1]?.body)).toContain("opaque");
});

it("cleans an opaque-only Gemini replay on a directly configured Messages endpoint", async () => {
  const call = { type: "tool_use", id: "lookup", name: "search", input: { query: "q" } };
  const tools = { type: "tool_result", tool_use_id: "lookup", content: "already executed" };
  const http = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ content: [
      { type: "thinking", thinking: "", replay_state: "gateway-token" }, call
    ] }))
    .mockResolvedValueOnce(Response.json({ error: { message: "Corrupted thought signature." } }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ content: [] }));
  try {
    const wire = platformWire(undefined, "google/gemini-pro");
    const post = (messages: unknown[]) => wire("https://test.example", { body: JSON.stringify({ messages }) });
    const messages = [{ role: "assistant", content: [call] }, { role: "user", content: [tools] }];
    await post([]);
    await expect(post(messages)).rejects.toThrow(/Gemini.*400/);
    expect(String(http.mock.calls[1][1]?.body)).toContain("gateway-token");
    await post(messages);
    const clean = String(http.mock.calls[2][1]?.body);
    expect(clean).toContain("already executed");
    expect(clean).not.toMatch(/gateway-token|replay_state|"tool_result"|"tool_use"/);
  } finally { http.mockRestore(); }
});

it("cleans a Gemini Messages turn whose signature arrived only in standard thinking.signature", async () => {
  const call = { type: "tool_use", id: "lookup", name: "search", input: { query: "q" } };
  const tools = { type: "tool_result", tool_use_id: "lookup", content: "already executed" };
  const http = vi.spyOn(globalThis, "fetch")
    .mockResolvedValueOnce(Response.json({ content: [
      { type: "thinking", thinking: "plan", signature: "std-thinking-sig" }, call
    ] }))
    .mockResolvedValueOnce(Response.json({ error: { message: "Corrupted thought signature." } }, { status: 400 }))
    .mockResolvedValueOnce(Response.json({ content: [] }));
  try {
    const wire = platformWire(undefined, "google/gemini-2.5-pro");
    const post = (messages: unknown[]) => wire("https://test.example", { body: JSON.stringify({ messages }) });
    const messages = [
      { role: "assistant", content: [{ type: "thinking", thinking: "plan", signature: "std-thinking-sig" }, call] },
      { role: "user", content: [tools] }
    ];
    await post([]);
    await expect(post(structuredClone(messages))).rejects.toThrow(/Gemini.*400/);
    await post(structuredClone(messages));
    const clean = String(http.mock.calls[2][1]?.body);
    expect(clean).toContain("already executed");
    expect(clean).not.toMatch(/std-thinking-sig|"thinking"|"tool_result"|"tool_use"/);
  } finally { http.mockRestore(); }
});
