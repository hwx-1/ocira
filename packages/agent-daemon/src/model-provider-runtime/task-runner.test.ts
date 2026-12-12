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
      return {
        providerId: "p1",
        usage: { inputTokens: 7, outputTokens: 3 }
      };
    });
    const execute = vi.fn(async (args: unknown) => ({ content: `skill:${(args as { name: string }).name}` }));
    const onText = vi.fn();

    const output = await runProviderTask({
      logicalModelId: "provider:cDE=.eA==",
      system: "system",
      prompt: "read skill",
      taskId: "task-test",
      onText,
      tools: {
        skill_read: {
          description: "read a skill",
          parameters: z.object({ pluginId: z.string(), name: z.string() }),
          execute
        } as never
      }
    });

    expect(output).toBe("done");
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
      return { providerId: "p1" };
    });
    await expect(runProviderTask({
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
    expect(requests).toHaveLength(2);
    expect(requests[1].messages.some((m) => m.role === "tool" && m.content.includes("denied"))).toBe(true);
  });
});
