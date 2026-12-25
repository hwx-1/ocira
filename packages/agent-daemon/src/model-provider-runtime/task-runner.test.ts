import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { CoreTool } from "ai";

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
import { TurnTiming } from "../context/turn-timing.js";
import { estimateContextTokens } from "../context/compaction.js";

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
    expect(first.tools[0].parameters).not.toHaveProperty("$schema");
    expect(first.tools[0].parameters).toHaveProperty("properties.pluginId.type", "string");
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
    // Ordinary large read receipts can now be fitted without any summary.
    // Force a genuinely overlong text history here to exercise summarization.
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
      messages: [{ role: "user", content: "原始任务" }, { role: "assistant", content: "过程".repeat(2400) },
        { role: "user", content: "继续" }, { role: "assistant", content: "正在执行" },
        { role: "user", content: "检查" }, { role: "assistant", content: "检查中" }],
      onText: () => undefined, tools: { read: { parameters: z.object({}), execute } as never } });
    expect(result).toBe("已完成"); expect(summaryCalls).toBeGreaterThan(0); expect(execute).toHaveBeenCalledTimes(5);
    expect(onCompactingChange.mock.calls.flat().join(",")).toMatch(/^(true,false)(,true,false)*$/);
    expect(requests.some((messages) => messages.some((m) => m.content.includes("[上下文压缩记录 v1]")))).toBe(true);
    expect(requests.at(-1)?.[0].content).toBe("原始任务");
  });

  it("每轮按当前工具与历史重配交接，先去附录再动回执，不把前一轮用量当成本轮输入", async () => {
    const detail = "内部附录".repeat(260);
    const original = [{ role: "user" as const, content: "当前任务" }];
    const execute = vi.fn(async () => "a".repeat(3000));
    const trace = new TurnTiming();
    const calls: Array<{system: string; messages: ProviderMessage[]; tools: unknown}> = [];
    generateMock.mockImplementation(async (_id, request, emit) => {
      calls.push(request);
      const first = calls.length === 1;
      if (first) emit({ type: "tool-call", id: "r", name: "read", arguments: "{}" });
      else emit({ type: "text-delta", text: "完成" });
      emit({ type: "finish", finishReason: first ? "tool-calls" : "stop" });
      return { providerId: "p", usage: { inputTokens: 2100, outputTokens: 1 } };
    });
    const output = await trace.run(() => runProviderTask({
      logicalModelId: "p", system: "角色", prompt: "", taskId: "t", contextWindow: 2400, messages: original,
      groupHandoff: { core: "关键交接", details: [detail] }, onText: () => undefined,
      tools: { read: { parameters: z.object({}), execute } }
    }));
    expect(output).toBe("完成");
    expect(execute).toHaveBeenCalledOnce();
    expect(calls).toHaveLength(2);
    expect(calls[0].system).toBe("角色\n\n关键交接\n\n" + detail);
    expect(calls[1].system).toBe("角色\n\n关键交接");
    expect(calls[0].messages).toEqual(original);
    expect(calls[1].messages).toEqual([original[0],
      { role: "assistant", content: "", toolCalls: [{ id: "r", name: "read", arguments: "{}" }] },
      { role: "tool", toolCallId: "r", content: "a".repeat(3000) }]);
    for (const call of calls) {
      expect(estimateContextTokens([call.system, call.tools, call.messages])).toBeLessThan(1920);
    }
    expect(trace.snapshot()).toMatchObject({ contextWindow: 2400, contextOmittedDetails: 1, contextCompactions: 0 });
    expect(Object.values(trace.snapshot()).every(Number.isSafeInteger)).toBe(true);
  });

  it("超长 JSON 回执保留尾部失败状态，下一步不会重放调用", async () => {
    const execute = vi.fn(async () => ({ stdout: "x".repeat(70_000), exitCode: 71, success: false }));
    generateMock.mockImplementation(async (_id, _request, emit) => {
      emit({ type: "tool-call", id: "same", name: "write", arguments: "{}" });
      emit({ type: "finish", finishReason: "tool-calls" });
      return { providerId: "p" };
    });
    await expect(runProviderTask({ logicalModelId: "p", system: "", prompt: "执行", taskId: "t",
      onText: () => undefined, tools: { write: { parameters: z.object({}), execute } }
    })).rejects.toThrow(/重复/);
    expect(execute).toHaveBeenCalledOnce();
    expect(generateMock).toHaveBeenCalledTimes(2);
    const message = generateMock.mock.calls[1][1].messages.at(-1);
    expect(message.toolCallId).toBe("same");
    expect(JSON.parse(message.content)).toMatchObject({ truncated: true, success: false, exitCode: 71 });
  });

  it("公开历史裁剪后续写仍使用原始边界，不将当前用户问题视作可选文本", async () => {
    const history = Array.from({ length: 10 }, (_, i) => ({ role: i % 2 ? "assistant" as const : "user" as const,
      content: "早期".repeat(200) }));
    const messages = [...history, { role: "user" as const, content: "当前问题" }];
    generateMock.mockImplementation(async (_id, _request, emit) => {
      const first = generateMock.mock.calls.length === 1;
      emit({ type: "text-delta", text: first ? "上半段" : "下半段" });
      emit({ type: "finish", finishReason: first ? "length" : "stop" });
      return { providerId: "p", usage: { inputTokens: 9999, outputTokens: 1 } };
    });
    const output = await runProviderTask({ logicalModelId: "p", system: "role", prompt: "", taskId: "t", messages,
      contextWindow: 2400, groupHandoff: { core: "关键交接", historyLength: history.length },
      onText: () => undefined, tools: {} });
    expect(output).toBe("上半段下半段");
    expect(generateMock).toHaveBeenCalledTimes(2);
    expect(generateMock.mock.calls[1][1].messages.slice(-3)).toMatchObject([
      { role: "user", content: "当前问题" }, { role: "assistant", content: "上半段" }, { role: "user" }
    ]);
    expect(messages.length).toBe(11);
  });

  it("consumes steering between a complete tool batch and the next Provider snapshot", async () => {
    const snapshots: ProviderMessage[][] = [];
    const takeSteering = vi.fn(() => "only review");
    generateMock.mockImplementation(async (_id: string, params: { messages: ProviderMessage[] }, emit: (event: unknown) => void) => {
      snapshots.push([...params.messages]);
      if (snapshots.length === 1) {
        for (const id of ["one", "two"]) emit({ type: "tool-call", id, name: "read", arguments: "{}" });
        emit({ type: "finish", finishReason: "tool-calls" });
      } else {
        emit({ type: "text-delta", text: "done" });
        emit({ type: "finish", finishReason: "stop" });
      }
      return { providerId: "fixture" };
    });
    await runProviderTask({
      logicalModelId: "p", system: "", prompt: "check", taskId: "t", onText: () => {}, takeSteering,
      tools: { read: { parameters: z.object({}), execute: async () => "read" } }
    });
    expect(takeSteering).toHaveBeenCalledTimes(1);
    expect(snapshots[1].slice(-3).map(message => message.role)).toEqual(["tool", "tool", "user"]);
    expect(snapshots[1].at(-1)?.content).toBe("only review");
  });

  it("Provider 内容过滤不能算成功", async () => {
    generateMock.mockImplementation(async (_id: string, _params: unknown, onEvent: (event: unknown) => void) => {
      onEvent({ type: "text-delta", text: "部分" });
      onEvent({ type: "finish", finishReason: "content-filter" });
      return { providerId: "p1" };
    });
    await expect(runProviderTask({ logicalModelId: "p", system: "", prompt: "问题", taskId: "t", onText: () => undefined, tools: {} })).rejects.toThrow(/内容过滤/);
  });

  it("Provider 只执行当前模型步骤已公开的工具；选择器不允许同一步绕过快照", async () => {
    const gates: string[] = [];
    const edit = vi.fn(async () => "原执行器检查权限");
    let opened = false;
    const select = { parameters: z.object({ profile: z.literal("edit") }), execute: async () => { opened = true; return "next"; } };
    const write = { parameters: z.object({}), execute: edit };
    const inputs: Array<{ tools: { name: string }[]; messages: ProviderMessage[] }> = [];
    generateMock.mockImplementation(async (_id: string, request: typeof inputs[number], emit: (event: unknown) => void) => {
      inputs.push(request);
      if (inputs.length === 1) {
        emit({ type: "tool-call", id: "select", name: "tools_select", arguments: '{"profile":"edit"}' });
        emit({ type: "tool-call", id: "early", name: "fs_editFile", arguments: "{}" });
      } else if (inputs.length === 2) {
        emit({ type: "tool-call", id: "approved-path", name: "fs_editFile", arguments: "{}" });
      } else emit({ type: "text-delta", text: "done" });
      emit({ type: "finish", finishReason: inputs.length < 3 ? "tool-calls" : "stop" });
      return { providerId: "fixture" };
    });
    const getStepTools = (): Record<string, CoreTool> => opened ? { tools_select: select, fs_editFile: write } : { tools_select: select };
    await expect(runProviderTask({ logicalModelId: "p", system: "", prompt: "fixture", taskId: "profile",
      onText: () => undefined, tools: getStepTools(), getStepTools, onToolEvent(event) {
        if (event.type === "tool-result") gates.push(`${event.toolCallId}:${JSON.stringify(event.result)}`);
      }
    })).resolves.toBe("done");
    expect(inputs[0].tools.map(tool => tool.name)).toEqual(["tools_select"]);
    expect(inputs[1].tools.map(tool => tool.name)).toEqual(["tools_select", "fs_editFile"]);
    expect(edit).toHaveBeenCalledExactlyOnceWith({}, expect.objectContaining({ toolCallId: "approved-path" }));
    expect(gates[1]).toContain("未知工具");
    expect(inputs[1].messages.some(message => message.toolCallId === "early" && message.content.includes("未知工具"))).toBe(true);
  });
});
