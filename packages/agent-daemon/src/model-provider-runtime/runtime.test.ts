import { isolatedCodePath } from "../plugin-runtime/isolation.js";
import http from "node:http";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { prepareAdapter } from "../plugin-runtime/adapter.js";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  buildProviderChildEnv,
  ProviderChild,
  ProviderRuntimeError
} from "./runtime.js";
import { redactProviderText } from "./protocol.js";

const here = path.dirname(fileURLToPath(import.meta.url));
const openaiEntry = path.join(here, "fixtures/openai-provider.ts");
const envEntry = path.join(here, "fixtures/env-provider.mjs");
const compiled = prepareAdapter(openaiEntry);
afterAll(compiled.cleanup);
const children: ProviderChild[] = [];
let server: http.Server;
let baseUrl = "";
let requests: Array<{ url?: string; authorization?: string; body: any }> = [];
let tmp = "";

function sse(data: unknown): string {
  return `data: ${JSON.stringify(data)}\n\n`;
}

beforeEach(async () => {
  requests = [];
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), "provider-runtime-"));
  server = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      requests.push({ url: req.url, authorization: req.headers.authorization, body });
      if (req.url === "/v1/models") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ data: [{ id: "mock-model" }] }));
        return;
      }
      if (req.url !== "/v1/chat/completions") {
        res.writeHead(404); res.end(); return;
      }
      if (body?.model === "rate-limited") {
        res.writeHead(429, { "content-type": "application/json", "Retry-After": "3" });
        res.end(JSON.stringify({ error: { message: "rate limit sk-test-secret123456", code: "rate_limit_exceeded" } }));
        return;
      }
      if (body?.model === "boom") {
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "refreshToken=super-secret-refresh" } }));
        return;
      }
      if (body?.model === "hang") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(sse({ choices: [{ delta: { content: "start" } }] }));
        return; // 保持连接，直到请求被 abort。
      }
      res.writeHead(200, { "content-type": "text/event-stream" });
      if (body?.tools?.length) {
        res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: "call-1", function: { name: "read_file", arguments: "" } }] } }] }));
        res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '{"path":' } }] } }] }));
        res.write(sse({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"a.txt"}' } }] }, finish_reason: "tool_calls" }] }));
      } else {
        for (const text of ["你好", "，", "world"]) {
          res.write(sse({ choices: [{ delta: { content: text } }] }));
        }
        res.write(sse({ choices: [{ delta: {}, finish_reason: "stop" }] }));
      }
      res.write(sse({ usage: { prompt_tokens: 11, completion_tokens: 7, prompt_tokens_details: { cached_tokens: 3 } }, choices: [] }));
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${address.port}/v1`;
});

afterEach(async () => {
  for (const child of children.splice(0)) await child.stop();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  server.closeAllConnections?.();
  fs.rmSync(tmp, { recursive: true, force: true });
});

function openAIClient(apiKey = "provider-local-secret"): ProviderChild {
  const child = new ProviderChild({
    providerId: "local-openai",
    entry: compiled.entry,
    upstream: { hosts: [new URL(baseUrl).host] },
    providerConfig: {
      baseUrl,
      apiKey,
      allowedHosts: ["127.0.0.1"],
      allowInsecureLocalhost: true
    },
    requestTimeoutMs: 5_000,
    probeTimeoutMs: 10_000
  });
  children.push(child);
  return child;
}

describe("ProviderChild OpenAI-compatible 独立进程", () => {
  it("发现模型并完成流式文本、工具参数聚合、用量与鉴权头发送", async () => {
    const child = openAIClient();
    await child.start();
    expect((await child.listModels()).map((model) => model.id)).toEqual(["mock-model"]);
    expect((await child.probe()).ok).toBe(true);

    const events: string[] = [];
    const text = await child.generate({
      model: "mock-model",
      messages: [{ role: "user", content: "hi" }]
    }, { onEvent: (event) => events.push(event.type) });
    expect(text.events.filter((e) => e.type === "text-delta").map((e: any) => e.text).join("")).toBe("你好，world");
    expect(text.usage).toMatchObject({ inputTokens: 11, outputTokens: 7, cachedInputTokens: 3 });
    expect(events).toContain("usage");
    expect(events.at(-1)).toBe("finish");

    const tool = await child.generate({
      model: "mock-model",
      messages: [{ role: "user", content: "read" }],
      tools: [{ name: "read_file", parameters: { type: "object" } }]
    });
    const call = tool.events.find((event) => event.type === "tool-call");
    expect(call).toMatchObject({ type: "tool-call", id: "call-1", name: "read_file", arguments: '{"path":"a.txt"}' });
    expect(JSON.parse((call as any).arguments)).toEqual({ path: "a.txt" });
    expect(requests.some((r) => r.authorization === "Bearer provider-local-secret")).toBe(true);
    expect(requests.find((r) => r.url === "/v1/chat/completions")?.body.stream).toBe(true);
  }, 30_000);

  it("AbortSignal 取消进行中的请求；限流/鉴权错误结构化且脱敏", async () => {
    const child = openAIClient();
    await child.start();
    const controller = new AbortController();
    const pending = child.generate({ model: "hang", messages: [{ role: "user", content: "wait" }] }, {
      signal: controller.signal,
      timeoutMs: 10_000
    });
    await new Promise((resolve) => setTimeout(resolve, 150));
    controller.abort();
    await expect(pending).rejects.toMatchObject({ code: "CANCELLED" });

    await expect(child.generate({ model: "rate-limited", messages: [{ role: "user", content: "x" }] }))
      .rejects.toMatchObject({ code: "RATE_LIMITED", retryAfterMs: 3000 });
    await expect(child.generate({ model: "boom", messages: [{ role: "user", content: "x" }] }))
      .rejects.toThrow(/\[REDACTED\]/);
    try {
      await child.generate({ model: "boom", messages: [{ role: "user", content: "x" }] });
    } catch (error) {
      expect((error as Error).message).not.toContain("super-secret-refresh");
      expect((error as Error).message).not.toContain("provider-local-secret");
    }
  }, 30_000);

  it("默认环境不含云会话/refreshToken/E2EE/其他厂商 key，反向 RPC 与越界读被拒绝", async () => {
    const allowed = path.join(tmp, "provider-data");
    fs.mkdirSync(allowed);
    const sample = path.join(allowed, "public.txt");
    fs.writeFileSync(sample, "fixture");
    const cloudSessionPath = path.join(tmp, "cloud-session.json");
    fs.writeFileSync(cloudSessionPath, JSON.stringify({ refreshToken: "cloud-secret-refresh" }), { mode: 0o600 });
    const protectedEnv = {
      MYAGENT_CLOUD_SESSION: "cloud-secret",
      MYAGENT_CLOUD_ACCESS_TOKEN: "cloud-access",
      CLOUD_REFRESH_TOKEN: "cloud-refresh",
      MYAGENT_REFRESH_TOKEN: "myagent-refresh",
      REMOTE_E2EE_PRIVATE_KEY: "e2ee-private",
      OPENAI_API_KEY: "openai-other-key",
      ANTHROPIC_API_KEY: "anthropic-other-key",
      GOOGLE_GENERATIVE_AI_API_KEY: "google-other-key",
      AWS_SECRET_ACCESS_KEY: "aws-other-key",
      DASHSCOPE_API_KEY: "dashscope-other-key",
      PROVIDER_TEST_VISIBLE: "visible",
      PATH: process.env.PATH,
      HOME: process.env.HOME
    };
    for (const [key, value] of Object.entries(protectedEnv)) process.env[key] = value;
    try {
      expect(() => buildProviderChildEnv({ OPENAI_API_KEY: "no" }, protectedEnv)).toThrow(/敏感环境变量/);
      const env = buildProviderChildEnv({ PROVIDER_TEST_VISIBLE: "visible" }, protectedEnv);
      expect(env.PROVIDER_TEST_VISIBLE).toBe("visible");
      for (const key of Object.keys(protectedEnv).filter((key) => key !== "PROVIDER_TEST_VISIBLE" && key !== "PATH" && key !== "HOME")) {
        expect(env[key]).toBeUndefined();
      }

      const child = new ProviderChild({
        providerId: "env-probe",
        entry: envEntry,
        env: { PROVIDER_TEST_VISIBLE: "visible" },
        // The allowed data directory and the simulated cloud session are siblings.
        readRoots: [allowed],
        probeTimeoutMs: 10_000
      });
      children.push(child);
      await child.start();
      const result = await (child as any).request("test.security", { cloudSessionPath, sample: isolatedCodePath((child as any).child, sample) }, 5_000) as any;
      expect(result.presentSensitiveKeys).toEqual([]);
      expect(result.visible).toBe("visible");
      expect(result.modelInvoke).toContain("UNAUTHORIZED");
      expect(result.sessionRead).toContain("UNAUTHORIZED");
      expect(result.sample).toBe("fixture");
      expect(result.cloudFile).toBe("ERR_ACCESS_DENIED");
      expect(result.pid).toBeGreaterThan(0);
      expect(child.snapshot().running).toBe(true);
    } finally {
      for (const key of Object.keys(protectedEnv)) delete process.env[key];
    }
  }, 30_000);

  it("错误文本遮蔽 Bearer、sk- 与 refreshToken", () => {
    const text = redactProviderText("Authorization: Bearer abc.def123 and refreshToken=do-not-show sk-abcdef123456", ["provider-local-secret"]);
    expect(text).not.toContain("abc.def123");
    expect(text).not.toContain("do-not-show");
    expect(text).not.toContain("sk-abcdef123456");
    expect(text).toContain("[REDACTED]");
    expect(new ProviderRuntimeError("TIMEOUT", "x").retryable).toBe(true);
  });
});
