import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ stream: vi.fn(), upsertDagNode: vi.fn() }));
vi.mock("../db/sqlite.js", () => ({ daemonDb: { getTask: () => undefined, getBot: () => undefined, upsertDagNode: state.upsertDagNode, recordUsage: vi.fn(), recordToolCall: vi.fn() } }));
vi.mock("../experts/loader.js", () => {
  const expert = { id: "coder", name: "Coder", systemPrompt: "expert-system", allowedTools: [], verification: [], capabilities: ["code", "delegate"], modelPreference: { temperature: 0, tier: "coding", preferredModelId: "m1" } };
  return { expertRegistry: { getExpert: (id: string) => id === "coder" ? expert : undefined, listExperts: () => [expert], listAutoRoutableExperts: () => [], filterToolsForExpert: () => ({}) }, rankExperts: () => [{ expert, score: 1 }], resolveExpertCandidate: () => expert, hasCapability: () => true };
});
vi.mock("../model-pool/gateway.js", () => ({ modelPool: { streamWithFallback: state.stream } }));
vi.mock("../system/settings.js", () => ({ engineSettings: { get: () => ({ execution: { maxNodesPerTask: 1 } }) } }));
vi.mock("../system/directives.js", () => ({ buildDirectives: () => "" }));
vi.mock("../system/bot-store.js", () => ({ loadBotPrompt: () => "" }));
vi.mock("../model-provider-runtime/global.js", () => ({ providerRegistry: { generate: vi.fn() } }));
vi.mock("../plugin-runtime/manager.js", () => ({ pluginRuntime: { skillPrompt: () => "", readSkill: () => "" } }));
// 提供一张带参数结构的工具表，用于验证纠错指令真的把「该工具要求的参数结构」回灌给了模型
vi.mock("../plugin-runtime/task-tools.js", async () => {
  const { z } = await import("zod");
  const writeFileSchema = z.object({
    filePath: z.string(),
    newContent: z.string(),
    reason: z.string()
  });
  const writeTool = { description: "写入文件", parameters: writeFileSchema };
  return { resolveTaskTools: () => ({ tools: { "fs.writeFile": writeTool }, scopedSystemTools: { "fs.writeFile": writeTool }, toolNames: ["fs.writeFile"] }) };
});
import { MultiExpertDagOrchestrator } from "./dag-engine.js";
import { MAX_TOOL_ARG_SELF_REPAIR_ROUNDS, TOOL_CALL_NOT_EXECUTED_RESULT } from "../model-pool/tool-arg-repair.js";

const node = { id: "step_1", title: "实现需求", expertId: "coder", instruction: "修改代码并验证", dependsOn: [] as string[], isVerificationStep: false };
const selected = { endpointId: "provider:cDE=.eA==", source: "byok" as const, strict: true };

function streamOf(parts: Array<Record<string, unknown>>) {
  return { fullStream: (async function* () { for (const part of parts) yield part; })() };
}

/** 复现事故：模型把 fs.writeFile 的参数写成 content（缺少必填的 newContent / reason）。 */
function invalidToolArgsError(toolName = "fs_writeFile", toolArgs = '{"filePath":"a.ts","content":"x"}') {
  return Object.assign(new Error(`Invalid arguments for tool ${toolName}: Type validation failed: Value: ${toolArgs}`), {
    name: "AI_InvalidToolArgumentsError",
    toolName,
    toolArgs
  });
}

function noSuchToolError(toolName: string) {
  return Object.assign(new Error(`Model tried to call unavailable tool '${toolName}'. Available tools: fs_writeFile.`), {
    name: "AI_NoSuchToolError",
    toolName,
    availableTools: ["fs_writeFile"]
  });
}

function setup() {
  const broadcast = vi.fn();
  const orchestrator = new MultiExpertDagOrchestrator({ broadcast, getAllSystemTools: () => ({}) as never });
  vi.spyOn(orchestrator, "planDag").mockResolvedValue({ goalSummary: "test", nodes: [node] } as never);
  return { orchestrator, broadcast };
}

type CapturedMessage = { role: string; content: unknown };

beforeEach(() => {
  state.stream.mockReset();
  state.upsertDagNode.mockReset();
});
afterEach(() => {
  vi.restoreAllMocks();
});

describe("模型写错工具调用时的自动纠错循环", () => {
  it("参数校验失败后保留已完成的工具结果、补「未执行」并回灌参数结构，模型改对即可继续完成任务", async () => {
    state.stream.mockImplementationOnce(() => ({
      fullStream: (async function* () {
        yield { type: "text-delta", textDelta: "先读现有实现，再改文件。" };
        yield { type: "tool-call", toolCallId: "c1", toolName: "fs_readFile", args: { filePath: "a.ts" } };
        yield { type: "tool-result", toolCallId: "c1", toolName: "fs_readFile", result: "file content" };
        // 第二个调用参数写错：SDK 直接抛错，整条流中断
        yield { type: "tool-call", toolCallId: "c2", toolName: "fs_writeFile", args: { filePath: "a.ts", content: "x" } };
        throw invalidToolArgsError();
      })()
    })).mockImplementationOnce(() => streamOf([
      { type: "text-delta", textDelta: "已按正确参数写入。" },
      { type: "finish", finishReason: "stop" }
    ]));

    const { orchestrator, broadcast } = setup();
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).resolves.toBeUndefined();
    expect(state.stream).toHaveBeenCalledTimes(2);

    const messages = state.stream.mock.calls[1][0].messages as CapturedMessage[];
    const assistant = [...messages].reverse().find((m) => m.role === "assistant");
    expect(JSON.stringify(assistant?.content)).toContain('"toolCallId":"c1"');
    expect(JSON.stringify(assistant?.content)).toContain('"toolCallId":"c2"');
    const tool = [...messages].reverse().find((m) => m.role === "tool");
    const toolContent = tool?.content as Array<{ toolCallId: string; result: unknown }>;
    expect(toolContent.find((entry) => entry.toolCallId === "c1")?.result).toBe("file content");
    expect(toolContent.find((entry) => entry.toolCallId === "c2")?.result).toEqual({
      isError: true,
      error: TOOL_CALL_NOT_EXECUTED_RESULT
    });

    const last = messages[messages.length - 1];
    expect(last.role).toBe("user");
    expect(String(last.content)).toContain("【工具参数自愈】");
    expect(String(last.content)).toContain("fs_writeFile");
    expect(String(last.content)).toContain("newContent");
    expect(String(last.content)).toContain("重新调用同一个工具");
    expect(JSON.stringify(broadcast.mock.calls)).toContain(`自动纠错 1/${MAX_TOOL_ARG_SELF_REPAIR_ROUNDS}`);
  });

  it("调用不存在的工具同样按模型自身失误自愈，并给出可用工具清单", async () => {
    state.stream.mockImplementationOnce(() => ({
      fullStream: (async function* () {
        yield { type: "tool-call", toolCallId: "c1", toolName: "fs.writeFile", args: {} };
        throw noSuchToolError("fs.writeFile");
      })()
    })).mockImplementationOnce(() => streamOf([
      { type: "text-delta", textDelta: "工具名已改正，文件写入完成。" },
      { type: "finish", finishReason: "stop" }
    ]));

    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).resolves.toBeUndefined();
    expect(state.stream).toHaveBeenCalledTimes(2);
    const messages = state.stream.mock.calls[1][0].messages as CapturedMessage[];
    const last = messages[messages.length - 1];
    expect(last.role).toBe("user");
    expect(String(last.content)).toContain("不存在的工具");
    expect(String(last.content)).toContain("可用工具：fs_writeFile");
  });

  it(`连续写错时最多自动纠错 ${MAX_TOOL_ARG_SELF_REPAIR_ROUNDS} 次，随后给出可读失败原因而不是静默中断`, async () => {
    state.stream.mockImplementation(() => ({
      fullStream: (async function* () {
        yield { type: "tool-call", toolCallId: "c1", toolName: "fs_writeFile", args: { content: "x" } };
        throw invalidToolArgsError();
      })()
    }));

    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected))
      .rejects.toThrow(/自动纠错未成功/);
    expect(state.stream).toHaveBeenCalledTimes(1 + MAX_TOOL_ARG_SELF_REPAIR_ROUNDS);
    // 纠错过程不能演变成死循环，也不能在同一个上下文里堆出连续的 user 消息
    const calls = state.stream.mock.calls;
    const messages = calls[calls.length - 1][0].messages as CapturedMessage[];
    expect(messages.some((m, index) => index > 0 && m.role === "user" && messages[index - 1].role === "user")).toBe(false);
  });

  it("模型自己改对后节点正常完成，不因为一次参数写错就把整轮任务打挂", async () => {
    state.stream.mockImplementationOnce(() => ({
      fullStream: (async function* () {
        yield { type: "tool-call", toolCallId: "c1", toolName: "fs_writeFile", args: { content: "x" } };
        throw invalidToolArgsError();
      })()
    })).mockImplementationOnce(() => streamOf([
      { type: "tool-call", toolCallId: "c2", toolName: "fs_writeFile", args: { filePath: "a.ts", newContent: "x", reason: "r" } },
      { type: "tool-result", toolCallId: "c2", toolName: "fs_writeFile", result: { status: "ok" } },
      { type: "step-finish" },
      { type: "text-delta", textDelta: "已按正确参数完成写入。" },
      { type: "finish", finishReason: "stop" }
    ]));

    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).resolves.toBeUndefined();
    expect(state.stream).toHaveBeenCalledTimes(2);
  });

  it("子 Agent 写错工具参数时同样自愈重试，不把子任务和整个节点一起打挂", async () => {
    const createArgs = { name: "改码员", role: "worker", systemPrompt: "只改指定文件并汇报结果", capabilities: ["code"] };
    const publishArgs = { title: "改文件", instruction: "把 a.ts 的内容改成 x" };
    // 主节点：创建子 Agent → 派发子任务 → 等待结果（工具由 SDK 执行，这里手工驱动同一条链路）
    state.stream.mockImplementationOnce((params: { tools: Record<string, { execute: (args: unknown, options: unknown) => Promise<unknown> }> }) => ({
      fullStream: (async function* () {
        const created = await params.tools.agent_create.execute(createArgs, { toolCallId: "t1", messages: [] });
        yield { type: "tool-call", toolCallId: "t1", toolName: "agent_create", args: createArgs };
        yield { type: "tool-result", toolCallId: "t1", toolName: "agent_create", result: created };
        const published = await params.tools.agent_publishTask.execute(publishArgs, { toolCallId: "t2", messages: [] });
        yield { type: "tool-call", toolCallId: "t2", toolName: "agent_publishTask", args: publishArgs };
        yield { type: "tool-result", toolCallId: "t2", toolName: "agent_publishTask", result: published };
        const waited = await params.tools.agent_waitTasks.execute({}, { toolCallId: "t3", messages: [] });
        yield { type: "tool-call", toolCallId: "t3", toolName: "agent_waitTasks", args: {} };
        yield { type: "tool-result", toolCallId: "t3", toolName: "agent_waitTasks", result: waited };
        yield { type: "text-delta", textDelta: "子 Agent 已完成文件修改。" };
        yield { type: "step-finish" };
        yield { type: "finish", finishReason: "stop" };
      })()
    }))
      // 子 Agent 第一次把参数写错
      .mockImplementationOnce(() => ({
        fullStream: (async function* () {
          yield { type: "tool-call", toolCallId: "s1", toolName: "fs_writeFile", args: { content: "x" } };
          throw invalidToolArgsError();
        })()
      }))
      // 子 Agent 拿到正确参数结构后改对
      .mockImplementationOnce(() => streamOf([
        { type: "text-delta", textDelta: "已按正确参数完成修改并说明验证结果。" },
        { type: "finish", finishReason: "stop" }
      ]))
      // 主节点收尾
      .mockImplementationOnce(() => streamOf([
        { type: "text-delta", textDelta: "子 Agent 结果已合并，任务完成。" },
        { type: "finish", finishReason: "stop" }
      ]));

    const { orchestrator, broadcast } = setup();
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).resolves.toBeUndefined();
    expect(state.stream).toHaveBeenCalledTimes(4);
    const subMessages = state.stream.mock.calls[2][0].messages as CapturedMessage[];
    const instruction = subMessages[subMessages.length - 1];
    expect(instruction.role).toBe("user");
    expect(String(instruction.content)).toContain("【工具参数自愈】");
    expect(JSON.stringify(subMessages)).toContain(TOOL_CALL_NOT_EXECUTED_RESULT);
    expect(JSON.stringify(broadcast.mock.calls)).toContain("自动纠错");
  });

  it("多步长任务中，中间步骤正常成功后重置连续纠错计数，不被分散的偶发拼写失误误杀", async () => {
    const failedStep = (id: string) => ({
      fullStream: (async function* () {
        yield { type: "tool-call", toolCallId: id, toolName: "fs_writeFile", args: { content: "x" } };
        throw invalidToolArgsError();
      })()
    });
    const okToolStep = (id: string) => streamOf([
      { type: "tool-call", toolCallId: id, toolName: "fs_writeFile", args: { filePath: "a.ts", newContent: "x", reason: "r" } },
      { type: "tool-result", toolCallId: id, toolName: "fs_writeFile", result: { status: "ok" } },
      { type: "step-finish" },
      { type: "finish", finishReason: "tool-calls" }
    ]);

    // 4 次分散的偶发参数写错（超过了连续上限 3），但每次之间都有正常完成的工具步：不应触发「连续失败」中断
    state.stream
      .mockImplementationOnce(() => failedStep("f1"))
      .mockImplementationOnce(() => okToolStep("ok1"))
      .mockImplementationOnce(() => failedStep("f2"))
      .mockImplementationOnce(() => okToolStep("ok2"))
      .mockImplementationOnce(() => failedStep("f3"))
      .mockImplementationOnce(() => okToolStep("ok3"))
      .mockImplementationOnce(() => failedStep("f4"))
      .mockImplementationOnce(() => streamOf([
        { type: "text-delta", textDelta: "所有步骤均已按正确参数完成。" },
        { type: "finish", finishReason: "stop" }
      ]));

    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).resolves.toBeUndefined();
    expect(state.stream).toHaveBeenCalledTimes(8);
  });
});
