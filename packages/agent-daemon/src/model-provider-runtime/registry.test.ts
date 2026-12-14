import { describe, expect, it, vi } from "vitest";
import { ProviderRegistry } from "./registry.js";
import type { ProviderChild } from "./runtime.js";

function fakeChild(models: Array<{ id: string; capabilities: string[] }>) {
  return {
    start: vi.fn(async () => undefined),
    stop: vi.fn(async () => undefined),
    listModels: vi.fn(async () => models),
    generate: vi.fn(async (_params: unknown, options?: { onEvent?: (event: unknown) => void }) => {
      options?.onEvent?.({ type: "text-delta", text: "hello" });
      options?.onEvent?.({ type: "finish", finishReason: "stop" });
      return { requestId: "r1", events: [], usage: { inputTokens: 1, outputTokens: 1 } };
    }),
    healthy: true
  } as unknown as ProviderChild;
}

describe("ProviderRegistry 模型路由", () => {
  it("断连丢弃未提交的工具调用，保留请求历史且不累计熔断次数", async () => {
    const child = fakeChild([{ id: "test", capabilities: ["tool_use"] }]);
    const registry = new ProviderRegistry(() => child);
    const [model] = await registry.register({ providerId: "p1", entry: "/tmp/fake-provider.mjs" });
    vi.mocked(child.generate).mockImplementationOnce(async (_params, options) => {
      options?.onEvent?.({ type: "text-delta", text: "hel" });
      options?.onEvent?.({ type: "tool-call", id: "lost", name: "write", arguments: "{}" });
      throw Object.assign(new Error("socket closed"), { code: "UNAVAILABLE" });
    });
    const events: unknown[] = [];
    const onRetry = vi.fn();
    await registry.generate(model.logicalModelId, {
      messages: [{ role: "user", content: "hello" }], requestId: "req", onRetry
    }, (event) => events.push(event));
    expect(onRetry).toHaveBeenCalledWith(expect.objectContaining({ attempt: 1, phase: "stream" }));
    expect(vi.mocked(child.generate).mock.calls[1][0].messages).toEqual(vi.mocked(child.generate).mock.calls[0][0].messages);
    expect(vi.mocked(child.generate).mock.calls[1][0].requestId).toBeUndefined();
    expect(events).toEqual([{ type: "text-delta", text: "hel" }, { type: "text-delta", text: "lo" }, { type: "finish", finishReason: "stop" }]);
    expect(registry.list()[0].consecutiveFailures).toBe(0);
    await registry.shutdown();
  });

  it("生成非 cloud- 逻辑 ID，进入任务模型快照，停用后不可调用", async () => {
    const child = fakeChild([{ id: "upstream-x", capabilities: ["tool_use"] }]);
    const registry = new ProviderRegistry(() => child);
    const models = await registry.register({ providerId: "p1", entry: "/tmp/fake-provider.mjs" });
    expect(models[0].logicalModelId.startsWith("provider:")).toBe(true);
    expect(models[0].logicalModelId.startsWith("cloud-")).toBe(false);
    expect(registry.taskModels()).toHaveLength(1);

    const id = models[0].logicalModelId;
    const result = await registry.generate(id, { messages: [{ role: "user", content: "hi" }] });
    expect(result.providerId).toBe("p1");
    expect(result.upstreamModelId).toBe("upstream-x");

    await registry.setEnabled("p1", false);
    expect(registry.taskModels()[0].available).toBe(false);
    await expect(registry.generate(id, { messages: [] })).rejects.toThrow(/未启用/);
    await registry.unregister("p1");
    expect(registry.taskModels()).toHaveLength(0);
    expect(child.stop).toHaveBeenCalled();
  });

  it("连续失败后熔断并退出可路由集合，成功或重新启用后恢复", async () => {
    const child = fakeChild([{ id: "upstream-x", capabilities: ["tool_use"] }]);
    const registry = new ProviderRegistry(() => child);
    const models = await registry.register({
      providerId: "p1",
      entry: "/tmp/fake-provider.mjs",
      providerConfig: { apiKey: "supersecret-provider-key" }
    });
    const id = models[0].logicalModelId;
    expect(registry.routableModels()).toHaveLength(1);

    for (let index = 0; index < 3; index++) {
      registry.recordFailure("p1", new Error(`upstream failed ${index} supersecret-provider-key`), 1000);
    }
    expect(registry.routableModels(1000)).toHaveLength(0);
    expect(registry.taskModels(1000)[0]).toMatchObject({
      available: false,
      unavailableReason: expect.stringContaining("熔断")
    });
    expect(JSON.stringify(registry.list()[0].lastError)).not.toContain("supersecret-provider-key");

    registry.recordSuccess("p1");
    expect(registry.routableModels()).toHaveLength(1);
    registry.recordFailure("p1", new Error("again"), 2000);
    registry.recordFailure("p1", new Error("again"), 2000);
    registry.recordFailure("p1", new Error("again"), 2000);
    await registry.setEnabled("p1", true);
    expect(registry.routableModels()).toHaveLength(1);
    expect(id.startsWith("provider:")).toBe(true);
    await registry.shutdown();
  });
});
