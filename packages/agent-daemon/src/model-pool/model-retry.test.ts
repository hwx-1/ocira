import { beforeEach, describe, expect, it, vi } from "vitest";
import type { LanguageModelV1 } from "ai";
import { GeminiSignatureRejectedError, ModelRetryBudget, ReplayText, retryableFailure } from "./model-retry.js";
import { TurnTiming } from "../context/turn-timing.js";
import { withModelRetries } from "./retrying-model.js";

const { delay } = vi.hoisted(() => ({ delay: vi.fn() }));
vi.mock("node:timers/promises", async (original) => ({
  ...await original<typeof import("node:timers/promises")>(), setTimeout: delay
}));

const reset = new TypeError("ECONNRESET: The socket connection was closed unexpectedly. For more information, pass `verbose: true`");
const params = { prompt: [], mode: { type: "regular" }, inputFormat: "messages" } as const;
const usage = { promptTokens: 3, completionTokens: 5 };
const finish = { type: "finish", finishReason: "stop", usage };
function stream(...parts: unknown[]) {
  return { rawCall: { rawPrompt: [], rawSettings: {} }, stream: new ReadableStream({
    start(controller) { for (const part of parts) controller.enqueue(part); controller.close(); }
  }) };
}
function modelWith(doStream: ReturnType<typeof vi.fn>, doGenerate = vi.fn()) {
  return { specificationVersion: "v1", provider: "test", modelId: "test", doStream, doGenerate } as unknown as LanguageModelV1;
}
async function read(model: LanguageModelV1, abortSignal?: AbortSignal) {
  const result = await model.doStream({ ...params, prompt: [], abortSignal });
  const reader = result.stream.getReader();
  const parts = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) return parts;
    parts.push(value);
  }
}

describe("model transport retries", () => {
  beforeEach(() => delay.mockReset().mockResolvedValue(undefined));

  it("recognizes Bun resets, nested Node errors, timeouts and retryable status codes", () => {
    expect(retryableFailure(reset)?.reason).toBe("ECONNRESET");
    expect(retryableFailure(new TypeError("fetch failed", { cause: { code: "UND_ERR_SOCKET" } }))?.reason).toBe("UND_ERR_SOCKET");
    expect(retryableFailure({ cause: { code: "ETIMEDOUT" } })?.reason).toBe("ETIMEDOUT");
    for (const status of [408, 429, 500, 502, 503, 504, 529]) expect(retryableFailure({ status })).toBeDefined();
    expect(retryableFailure({ statusCode: 429, responseHeaders: { "Retry-After": "6" } })?.retryAfterMs).toBe(6000);
    const date = new Date(Date.now() + 20_000).toUTCString();
    expect(retryableFailure({ status: 503, headers: new Headers({ "retry-after": date }) })?.retryAfterMs).toBeGreaterThan(18_000);
  });

  it("does not retry cancellation, tool execution, permanent input, payment or credential errors", () => {
    for (const error of [
      { name: "AbortError", cause: reset }, { name: "AI_ToolExecutionError", cause: reset },
      { code: "INVALID_PARAMS" }, { status: 429, responseBody: '{"code":"insufficient_quota"}' },
      new Error("model response failed validation"), ...[400, 401, 402, 403, 404, 413, 422].map(statusCode => ({ statusCode, cause: reset }))
    ]) expect(retryableFailure(error)).toBeUndefined();
  });

  it("only resends once after a wire-confirmed context change, never for an identical signature or ordinary 400", async () => {
    const error = new GeminiSignatureRejectedError();
    const request = vi.fn().mockRejectedValue(error);
    await expect(new ModelRetryBudget().run(request)).rejects.toBe(error);
    expect(request).toHaveBeenCalledTimes(1);
    const repaired = vi.fn().mockRejectedValue(new GeminiSignatureRejectedError(true));
    const onRetry = vi.fn();
    await expect(new ModelRetryBudget(undefined, onRetry).run(repaired)).rejects.toThrow(/Gemini/);
    expect(repaired).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ delayMs: 0, limit: 1 }));
    expect(delay).not.toHaveBeenCalled();
    expect(retryableFailure({ statusCode: 400, message: "Corrupted thought signature." })).toBeUndefined();
    expect(retryableFailure({ name: "AI_ToolExecutionError", cause: error })).toBeUndefined();
  });

  it("bounds retries without any UI observer, tracks jitter and honors server delay", async () => {
    const request = vi.fn().mockRejectedValueOnce({ statusCode: 429, responseHeaders: { "retry-after": "3" } })
      .mockRejectedValue(reset);
    await expect(new ModelRetryBudget().run(request)).rejects.toThrow("已重试 6 次");
    expect(request).toHaveBeenCalledTimes(7);
    expect(delay.mock.calls[0][0]).toBe(3000);
    for (let i = 1; i < 6; i++) {
      expect(delay.mock.calls[i][0]).toBeGreaterThanOrEqual(Math.min(15_000, 800 * 2 ** i) * 0.8);
      expect(delay.mock.calls[i][0]).toBeLessThanOrEqual(Math.ceil(Math.min(15_000, 800 * 2 ** i) * 1.2));
    }
    await expect(new ModelRetryBudget().wait({ status: 503, headers: { "Retry-After": "600" } }, "request"))
      .rejects.toThrow("超过自动等待上限");
    expect(delay).toHaveBeenCalledTimes(6);
  });

  it.each([{ status: 503 }, { status: 429 }, { code: "ECONNRESET" }, { code: "ENOTFOUND" }])(
    "covers 30 to 60 seconds of transient errors %j", async failure => {
      const request = vi.fn().mockRejectedValue(failure);
      await expect(new ModelRetryBudget().run(request)).rejects.toThrow(/已重试 6 次/);
      const total = delay.mock.calls.reduce((sum, args) => sum + Number(args[0]), 0);
      expect(total).toBeGreaterThanOrEqual(30_000);
      expect(total).toBeLessThanOrEqual(60_000);
    }
  );

  it("never cuts short Retry-After or lets cumulative backoffs exceed a minute", async () => {
    const request = vi.fn().mockRejectedValue({ status: 429, headers: { "Retry-After": "35" } });
    await expect(new ModelRetryBudget().run(request)).rejects.toThrow(/超过自动等待上限/);
    expect(delay.mock.calls.map(args => args[0])).toEqual([35_000]);
  });

  it("retries DNS lookup failures (ENOTFOUND) as transient transport errors", () => {
    expect(retryableFailure(new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }))?.reason).toBe("ENOTFOUND");
    expect(retryableFailure(new Error("getaddrinfo ENOTFOUND api.example.com"))?.reason).toBe("ENOTFOUND");
  });

  it("cancels before reconnecting and keeps secrets out of progress events", async () => {
    const controller = new AbortController();
    const onRetry = vi.fn(() => controller.abort());
    const request = vi.fn().mockRejectedValue(Object.assign(new Error("secret value"), { code: "ECONNRESET" }));
    await expect(new ModelRetryBudget(controller.signal, onRetry).run(request)).rejects.toMatchObject({ name: "AbortError" });
    expect(request).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(onRetry.mock.calls)).not.toContain("secret");
  });

  it("keeps the request budget per model step, including non-streaming calls", async () => {
    const generate = vi.fn().mockRejectedValueOnce(reset).mockResolvedValue({ text: "ok", finishReason: "stop", usage });
    const onRetry = vi.fn();
    const model = withModelRetries(modelWith(vi.fn(), generate), onRetry);
    await expect(model.doGenerate({ ...params, prompt: [] })).resolves.toMatchObject({ text: "ok" });
    expect(generate).toHaveBeenCalledTimes(2);
    expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1, phase: "request" }));
  });

  it("retries incomplete responses and preserves only committed tool calls", async () => {
    const call = { type: "tool-call", toolCallType: "function", toolCallId: "old", toolName: "writeFile", args: "{}" };
    const success = { ...call, toolCallId: "new" };
    const text = (textDelta: string) => ({ type: "text-delta", textDelta });
    const send = vi.fn().mockResolvedValueOnce(stream(text("读取"), call, { type: "error", error: reset }))
      .mockResolvedValueOnce(stream(text("读"), text("取"), { ...finish, finishReason: "unknown" }))
      .mockResolvedValueOnce(stream(text("读取完成"), success, { ...finish, finishReason: "tool-calls" }));
    const trace = new TurnTiming();
    const result = await trace.run(() => read(withModelRetries(modelWith(send))));
    expect(trace.snapshot()).toMatchObject({ calls: 1, attempts: 3, retries: 2, firstSignalMs: expect.any(Number) });
    expect(result.filter((part) => part.type === "tool-call")).toEqual([success]);
    expect(result.filter((part) => part.type === "text-delta").map((part) => part.textDelta).join("")).toBe("读取完成");
    expect(send).toHaveBeenCalledTimes(3);
  });

  it("shares one budget across mid-stream failures and failed reconnects", async () => {
    const send = vi.fn().mockResolvedValueOnce(stream()).mockRejectedValue(reset);
    await expect(read(withModelRetries(modelWith(send)))).rejects.toThrow("已重试 6 次");
    expect(send).toHaveBeenCalledTimes(7);
    expect(delay).toHaveBeenCalledTimes(6);
  });

  it("reconnects an idle stream and releases its reader without timing out live streams", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      let source!: ReadableStreamDefaultController;
      const first = new ReadableStream({ start(controller) { source = controller; }, cancel });
      const send = vi.fn().mockResolvedValueOnce({ stream: first }).mockResolvedValueOnce(stream(finish));
      const onRetry = vi.fn();
      const result = read(withModelRetries(modelWith(send), onRetry));
      await vi.advanceTimersByTimeAsync(200_000);
      source.enqueue({ type: "text-delta", textDelta: "working" });
      await vi.advanceTimersByTimeAsync(200_000);
      expect(onRetry).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100_001);
      await expect(result).resolves.toContainEqual(finish);
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ phase: "stream", reason: "TIMEOUT" }));
    } finally { vi.useRealTimers(); }
  });

  it("aborts a blocked reader even if its adapter ignores the signal", async () => {
    const abort = new AbortController();
    const cancel = vi.fn();
    const send = vi.fn().mockResolvedValue({ stream: new ReadableStream({ cancel }) });
    const result = read(withModelRetries(modelWith(send)), abort.signal);
    await new Promise<void>((resolve) => setImmediate(resolve));
    abort.abort();
    await expect(result).rejects.toMatchObject({ name: "AbortError" });
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(delay).not.toHaveBeenCalled();
  });

  it("does not mix two diverging sentences into one", () => {
    const replay = new ReplayText();
    expect(replay.push("第一种方法")).toBe("第一种方法");
    replay.restart();
    expect(replay.push("第")).toBe("");
    expect(replay.push("二种方法")).toBe("\n\n第二种方法");
  });

  it("keeps the visible draft through divergent retries and commits only the completed replacement", async () => {
    const text = (textDelta: string) => ({ type: "text-delta", textDelta });
    const interrupted = { type: "error", error: reset };
    const send = vi.fn()
      .mockResolvedValueOnce(stream(text("【思路摘要】初稿\n第一"), interrupted))
      .mockResolvedValueOnce(stream(text("【思路摘要】"), text("改稿"), text("\n第二"), interrupted))
      .mockResolvedValueOnce(stream(text("【思路摘要】终稿\n"), text("第三"), finish));
    const replace = vi.fn();
    const activity = vi.fn();
    const parts = await read(withModelRetries(modelWith(send), undefined, replace, activity));
    expect(parts.filter(p => p.type === "text-delta")).toEqual([text("【思路摘要】初稿\n第一")]);
    expect(replace).toHaveBeenCalledExactlyOnceWith("【思路摘要】终稿\n第三");
    expect(activity).toHaveBeenCalledTimes(5);
    expect(activity.mock.calls.flat()).toEqual([]);
  });

  it("continues to stream a matching replay, but never appends a failed divergent attempt", async () => {
    const replay = new ReplayText(vi.fn());
    expect(replay.push("已经")).toBe("已经");
    replay.restart();
    expect(replay.push("已经收到")).toBe("收到");
    replay.restart();
    expect(replay.push("新的回复")).toBe("");
    expect(replay.push("未完成")).toBe("");
    expect(replay.replacement).toBe("新的回复未完成");
  });
});
