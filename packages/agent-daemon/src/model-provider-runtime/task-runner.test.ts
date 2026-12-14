import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

const { generateMock, recordUsageMock } = vi.hoisted(() => ({
  generateMock: vi.fn(),
  recordUsageMock: vi.fn()
}));

vi.mock("./global.js", () => ({
  providerRegistry: { generate: generateMock }
}));
vi.mock("../db/sqlite.js", () => ({
  daemonDb: { recordUsage: recordUsageMock }
}));

import { runProviderTask } from "./task-runner.js";
import type { ProviderMessage } from "./protocol.js";

describe("Provider 任务工具循环", () => {
  beforeEach(() => {
    generateMock.mockReset();
    recordUsageMock.mockReset();
  });
  afterEach(() => vi.clearAllMocks());

  it("发送 JSON Schema 工具、执行 skill.read，并把结果回传后结束", async () => {
    const calls: unknown[][] = [];
    generateMock.mockImplementation(async (_id: string, params: unknown, onEvent: (event: unknown) => void) => {
      const step = calls.length;
      calls.push([params]);
      if (step === 0) {
        onEvent({
          type: "tool-call",
          id: "call-skill-1",
          name: "skill_read",
          arguments: JSON.stringify({ pluginId: "p1", name: "demo" })
        });
      } else {
        onEvent({ type: "text-delta", text: "done" });
      }
      onEvent({ type: "finish", finishReason: step === 0 ? "tool-calls" : "stop" });
      return {
        providerId: "p1",
        usage: { inputTokens: 7, outputTokens: 3 }
      };
    });
    const execute = vi.fn(async (args: unknown) => ({ content: `skill:${(args as { name: string }).name}` }));
    const onText = vi.fn();
    const events: string[] = [];

    const output = await runProviderTask({
      logicalModelId: "provider:cDE=.eA==",
      system: "system",
      prompt: "read skill",
      taskId: "task-test",
      onText,
      onToolEvent: (event) => events.push(`${event.type}:${event.toolCallId}`),
      onStepFinish: () => events.push("step-finish"),
      tools: {
        skill_read: {
          description: "read a skill",
          parameters: z.object({ pluginId: z.string(), name: z.string() }),
          execute
        } as never
      }
    });

    expect(output).toBe("done");
    expect(events).toEqual(["tool-call:call-skill-1", "tool-result:call-skill-1", "step-finish", "step-finish"]);
    expect(execute).toHaveBeenCalledWith(
      { pluginId: "p1", name: "demo" },
      expect.objectContaining({ toolCallId: "call-skill-1" })
    );
    expect(calls).toHaveLength(2);
    const first = calls[0][0] as { tools: Array<{ name: string; parameters: Record<string, unknown> }> };
    expect(first.tools[0].name).toBe("skill_read");
    expect(first.tools[0].parameters).toMatchObject({ type: "object", required: ["pluginId", "name"] });
    const second = calls[1][0] as {
      messages: Array<{ role: string; content: string; toolCallId?: string; toolCalls?: unknown[] }>;
    };
    expect(second.messages.some((m) => m.role === "assistant" && m.toolCalls?.length === 1)).toBe(true);
    expect(second.messages.some((m) => m.role === "tool" && m.toolCallId === "call-skill-1" && m.content.includes("skill:demo"))).toBe(true);
    expect(recordUsageMock).toHaveBeenCalledTimes(2);
    expect(recordUsageMock.mock.calls[0][0]).toMatchObject({
      traceId: "task-test",
      endpointId: "provider:p1",
      isSuccess: true
    });
  });

  it("工具抛错时把错误回传给模型；超过步数上限明确失败", async () => {
    const requests: Array<{ messages: ProviderMessage[] }> = [];
    generateMock.mockImplementation(async (_id: string, params: { messages: ProviderMessage[] }, onEvent: (event: unknown) => void) => {
      requests.push(params);
      onEvent({ type: "tool-call", id: `call-${requests.length}`, name: "bad_tool", arguments: "{}" });
      onEvent({ type: "finish", finishReason: "tool-calls" });
      return { providerId: "p1" };
    });
    const events: Array<{ type: string; result?: unknown }> = [];
    await expect(runProviderTask({
      onToolEvent: (event) => events.push(event),
      logicalModelId: "provider:x",
      system: "",
      prompt: "loop",
      taskId: "task-loop",
      maxSteps: 2,
      onText: () => undefined,
      tools: {
        bad_tool: {
          description: "throws",
          parameters: z.object({}),
          execute: async () => { throw new Error("denied"); }
        } as never
      }
    })).rejects.toThrow(/最大步数/);
    expect(events.filter((event) => event.type === "tool-result")).toEqual([expect.objectContaining({ result: { error: "denied" } }), expect.objectContaining({ result: { error: "denied" } })]);
    expect(requests).toHaveLength(2);
    expect(requests[1].messages.some((m) => m.role === "tool" && m.content.includes("denied"))).toBe(true);
  });
  it("Provider 输出达到长度限制时继续并保留已生成的内容", async () => {
    const snapshots: ProviderMessage[][] = [];
    generateMock.mockImplementation(async (_id: string, params: { messages: ProviderMessage[] }, onEvent: (event: unknown) => void) => {
      snapshots.push(structuredClone(params.messages));
      const first = snapshots.length === 1;
      onEvent({ type: "text-delta", text: first ? "上半段" : "下半段" });
      onEvent({ type: "finish", finishReason: first ? "length" : "stop" });
      return { providerId: "p1" };
    });
    const output = await runProviderTask({ logicalModelId: "p", system: "", prompt: "问题", taskId: "t", onText: () => undefined, tools: {} });
    expect(output).toBe("上半段下半段");
    expect(snapshots[1]).toContainEqual({ role: "assistant", content: "上半段" });
  });

  it("Provider 达到阈值时摘要历史，工具只执行一次并继续", async () => {
    let step = 0; let summaryCalls = 0;
    const requests: ProviderMessage[][] = [];
    generateMock.mockImplementation(async (_id: string, params: { requestId: string; messages: ProviderMessage[] }, onEvent: (event: unknown) => void) => {
      if (params.requestId.includes("-compact-")) {
        summaryCalls++; onEvent({ type: "text-delta", text: "已调用的工具结果及待办摘要" }); onEvent({ type: "finish", finishReason: "stop" });
      } else {
        requests.push(structuredClone(params.messages));
        if (step < 5) onEvent({ type: "tool-call", id: `call-${step}`, name: "read", arguments: "{}" });
        else onEvent({ type: "text-delta", text: "已完成" });
        onEvent({ type: "finish", finishReason: step++ < 5 ? "tool-calls" : "stop" });
      }
      return { providerId: "p1" };
    });
    const execute = vi.fn(async () => ({ content: "x".repeat(3500) }));
    const onCompactingChange = vi.fn();
    const result = await runProviderTask({ logicalModelId: "p", system: "", prompt: "原始任务", taskId: "t", contextWindow: 5000, onCompactingChange,
      onText: () => undefined, tools: { read: { parameters: z.object({}), execute } as never } });
    expect(result).toBe("已完成"); expect(summaryCalls).toBeGreaterThan(0); expect(execute).toHaveBeenCalledTimes(5);
    expect(onCompactingChange.mock.calls.flat().join(",")).toMatch(/^(true,false)(,true,false)*$/);
    expect(requests.some((messages) => messages.some((m) => m.content.includes("[上下文压缩记录 v1]")))).toBe(true);
    expect(requests.at(-1)?.[0].content).toBe("原始任务");
  });

  it("Provider 内容过滤不能算成功", async () => {
    generateMock.mockImplementation(async (_id: string, _params: unknown, onEvent: (event: unknown) => void) => {
      onEvent({ type: "text-delta", text: "部分" });
      onEvent({ type: "finish", finishReason: "content-filter" });
      return { providerId: "p1" };
    });
    await expect(runProviderTask({ logicalModelId: "p", system: "", prompt: "问题", taskId: "t", onText: () => undefined, tools: {} })).rejects.toThrow(/内容过滤/);
  });

});
