import { createServer, type Server } from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

vi.mock("../db/sqlite.js", () => ({ daemonDb: {
  listLogicalModels: () => [], listPersistedEndpoints: () => [],
  getUsageStats: () => ({ totalCalls: 0, totalInputTokens: 0, totalOutputTokens: 0, perEndpoint: new Map() }),
  recordUsage: vi.fn()
} }));
vi.mock("../model-provider-runtime/global.js", () => ({ providerRegistry: { taskModels: () => [], routableModels: () => [] } }));
vi.mock("../system/settings.js", () => ({ engineSettings: { get: () => ({ models: { hiddenIds: [] } }) } }));
vi.mock("../system/cloud-session.js", () => ({ cloudSession: { getCloudUrl: () => "", getAccessToken: async () => undefined } }));
import { ModelPoolGateway } from "./gateway.js";
import { StreamContinuationCapture } from "../orchestrator/stream-continuation.js";
import type { CoreMessage } from "ai";
let server: Server | undefined;
afterEach(async () => { if (server) await new Promise<void>((resolve) => server!.close(() => resolve())); server = undefined; });

describe("native SDK context flow", () => {
  it("真实 AI SDK 与本地模拟 API：压缩后执行工具一次，续跑并完成", async () => {
    let summaries = 0; let streams = 0;
    const requests: Array<Record<string, unknown>> = [];
    server = createServer(async (req, res) => {
      const chunks: Buffer[] = []; for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>; requests.push(body);
      if (!body.stream) {
        summaries++;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id: "summary", object: "chat.completion", created: 1, model: "mock", choices: [{ index: 0, message: { role: "assistant", content: "历史摘要：已查看文件，接下来继续执行。" }, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } }));
        return;
      }
      const step = streams++;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      const emit = (delta: unknown, reason: unknown) => res.write(`data: ${JSON.stringify({ id: "s", object: "chat.completion.chunk", created: 1, model: "mock", choices: [{ index: 0, delta, finish_reason: reason }] })}\n\n`);
      if (step === 0) {
        emit({ role: "assistant", tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "read", arguments: "{}" } }] }, null);
        emit({}, "tool_calls");
      } else {
        emit({ role: "assistant", content: "已完成。" }, null); emit({}, "stop");
      }
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((resolve) => server!.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as { port: number }).port;
    const gateway = new ModelPoolGateway();
    gateway.registerLogicalModel({ id: "mock-model", displayName: "Mock", capabilities: ["coding", "tool_use"], contextWindow: 10000, fallbackIds: [] });
    gateway.registerEndpoint({ endpointId: "mock-ep", logicalModelId: "mock-model", providerType: "openai-compatible", baseUrl: `http://127.0.0.1:${port}/v1`, actualModelName: "mock", apiKey: "test", weight: 1, enabled: true, circuitOpenUntil: 0, consecutiveFailures: 0 });
    const messages: CoreMessage[] = [
      { role: "user", content: "原始任务" }, { role: "assistant", content: "历史内容".repeat(400) },
      { role: "user", content: "继续" }, { role: "assistant", content: "进度一" }, { role: "user", content: "继续" },
      { role: "assistant", content: "进度二" }, { role: "user", content: "进行工具调用" }
    ];
    const execute = vi.fn(async () => ({ text: "文件内容" }));
    const common = { traceId: "t", expertId: "e", system: "sys", endpointId: "mock-ep", logicalModelId: "mock-model", strict: true,
      messages, contextManagedSteps: true, tools: { read: { parameters: z.object({}), execute } }, maxSteps: 24 };
    const capture = new StreamContinuationCapture(); let reason = "";
    for await (const part of gateway.streamWithFallback({ ...common, lastInputTokens: 8000 }).fullStream) {
      if (part.type === "error") throw part.error;
      if (part.type === "tool-call") capture.addCall(part.toolCallId, part.toolName, part.args);
      if (part.type === "tool-result") capture.addResult(part.toolCallId, part.toolName, part.result);
      if (part.type === "text-delta" && typeof part.textDelta === "string") capture.addText(part.textDelta);
      if (part.type === "step-finish") capture.finishStep(true);
      if (part.type === "finish" && "finishReason" in part) reason = String(part.finishReason);
    }
    capture.finishStep(); expect(reason).toBe("tool-calls"); expect(capture.safe).toBe(true); expect(capture.lastStepHadTools).toBe(true);
    messages.push(...capture.messages, { role: "user", content: "继续" });
    let output = "";
    for await (const part of gateway.streamWithFallback(common).fullStream) {
      if (part.type === "error") throw part.error;
      if (part.type === "text-delta") output += part.textDelta;
    }
    expect(output).toBe("已完成。"); expect(execute).toHaveBeenCalledTimes(1); expect(summaries).toBe(1); expect(streams).toBe(2);
    expect(JSON.stringify(requests[2])).toContain("call-1");
  });
});
