import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

const state = vi.hoisted(() => ({ stream: vi.fn(), upsertDagNode: vi.fn() }));
vi.mock("../db/sqlite.js", () => ({ daemonDb: { getTask: () => undefined, getBot: () => undefined, upsertDagNode: state.upsertDagNode, recordUsage: vi.fn(), recordToolCall: vi.fn() } }));
vi.mock("../experts/loader.js", () => {
  const expert = { id: "coder", name: "Coder", systemPrompt: "expert-system", allowedTools: [], verification: [], capabilities: ["code"], modelPreference: { temperature: 0, tier: "coding", preferredModelId: "m1" } };
  return { expertRegistry: { getExpert: (id: string) => id === "coder" ? expert : undefined, listExperts: () => [expert], listAutoRoutableExperts: () => [], filterToolsForExpert: () => ({}) }, rankExperts: () => [{ expert, score: 1 }], resolveExpertCandidate: () => expert, hasCapability: () => true };
});
vi.mock("../model-pool/gateway.js", () => ({ modelPool: { streamWithFallback: state.stream } }));
vi.mock("../system/settings.js", () => ({ engineSettings: { get: () => ({ execution: { maxNodesPerTask: 1 } }) } }));
vi.mock("../system/directives.js", () => ({ buildDirectives: () => "" }));
vi.mock("../system/bot-store.js", () => ({ loadBotPrompt: () => "" }));
vi.mock("../model-provider-runtime/global.js", () => ({ providerRegistry: { generate: vi.fn() } }));
vi.mock("../plugin-runtime/manager.js", () => ({ pluginRuntime: { skillPrompt: () => "", readSkill: () => "" } }));
vi.mock("../plugin-runtime/task-tools.js", () => ({ resolveTaskTools: () => ({ tools: {}, toolNames: [] }) }));
import { MultiExpertDagOrchestrator } from "./dag-engine.js";

const node = { id: "step_1", title: "实现需求", expertId: "coder", instruction: "修改代码并验证", dependsOn: [] as string[], isVerificationStep: false };
function streamOf(parts: Array<Record<string, unknown>>) { return { fullStream: (async function* () { for (const part of parts) yield part; })() }; }
function setup(nodes = [node]) {
  const broadcast = vi.fn();
  const orchestrator = new MultiExpertDagOrchestrator({ broadcast, getAllSystemTools: () => ({}) as never });
  vi.spyOn(orchestrator, "planDag").mockResolvedValue({ goalSummary: "test", nodes } as never);
  return { orchestrator, broadcast };
}
const selected = { endpointId: "provider:cDE=.eA==", source: "byok" as const, strict: true };
const tempDirs: string[] = [];
afterEach(async () => { await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true }))); });
beforeEach(() => { state.stream.mockReset(); state.upsertDagNode.mockReset(); });

describe("DAG 续跑与完成判定", () => {
  it("工具步数耗尽后保留工具调用及结果、带工具继续，而不是用无工具摘要冒充完成", async () => {
    state.stream.mockImplementationOnce(() => streamOf([
      { type: "text-delta", textDelta: "我先查看代码。" },
      { type: "tool-call", toolCallId: "c1", toolName: "read_file", args: { path: "a" } },
      { type: "tool-result", toolCallId: "c1", toolName: "read_file", result: "file content" },
      { type: "step-finish" }, { type: "finish", finishReason: "tool-calls" }
    ])).mockImplementationOnce(() => streamOf([
      { type: "text-delta", textDelta: "已经实现修改，验证测试通过。" }, { type: "finish", finishReason: "stop" }
    ]));
    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).resolves.toBeUndefined();
    expect(state.stream).toHaveBeenCalledTimes(2);
    const next = state.stream.mock.calls[1][0];
    expect(next.tools).toBeDefined();
    expect(next.messages.map((m: { role: string }) => m.role)).toEqual(["user", "assistant", "tool"]);
    expect(next.messages).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "assistant", content: expect.arrayContaining([expect.objectContaining({ type: "tool-call", toolCallId: "c1" })]) }),
      expect.objectContaining({ role: "tool", content: expect.arrayContaining([expect.objectContaining({ toolCallId: "c1", result: "file content" })]) })
    ]));
  });
  it("工具结果缺失时不重放有副作用的调用，节点及任务失败", async () => {
    state.stream.mockImplementation(() => streamOf([
      { type: "tool-call", toolCallId: "c1", toolName: "write", args: {} }, { type: "finish", finishReason: "tool-calls" }
    ]));
    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).rejects.toThrow(/未完成节点/);
    expect(state.stream).toHaveBeenCalledTimes(1);
  });
  it("输出长度限制会续写，达到安全上限后失败而不是假完成", async () => {
    state.stream.mockImplementation(() => streamOf([{ type: "text-delta", textDelta: "片段内容" }, { type: "finish", finishReason: "length" }]));
    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).rejects.toThrow(/未完成节点/);
    expect(state.stream).toHaveBeenCalledTimes(4);
  });
  it("部分节点成功、其他节点失败时，整个任务不能标记完成", async () => {
    state.stream.mockImplementationOnce(() => streamOf([{ type: "text-delta", textDelta: "调查已完成。" }, { type: "finish", finishReason: "stop" }]))
      .mockImplementationOnce(() => streamOf([{ type: "finish", finishReason: "stop" }]));
    const { orchestrator } = setup([node, { ...node, id: "step_2", title: "实现", dependsOn: ["step_1"] }]);
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).rejects.toThrow(/未完成节点/);
  });
  it("流突然结束且没有 finish，不能当成成功", async () => {
    state.stream.mockImplementation(() => streamOf([{ type: "text-delta", textDelta: "已经完成了全部任务。" }]));
    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).rejects.toThrow(/未完成节点/);
  });

  it("摘要或工具流异常保留具体原因，不给访谈或验证节点派写入型修复任务", async () => {
    for (const isVerificationStep of [false, true]) {
      state.stream.mockClear();
      state.stream.mockImplementation(() => streamOf([{ type: "error", error: new Error("上下文摘要未正常完成") }]));
      const { orchestrator, broadcast } = setup([{ ...node, isVerificationStep }]);
      await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).rejects.toThrow("上下文摘要未正常完成");
      expect(state.stream).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(broadcast.mock.calls)).not.toContain("自动修复");
    }
  });

  it("工具返回后以 stop 结束的响应也需要把结果交给模型，不能把调用前的正文当成最终回答", async () => {
    state.stream.mockImplementationOnce(() => streamOf([
      { type: "text-delta", textDelta: "现在开始执行。" },
      { type: "tool-call", toolCallId: "id", toolName: "fs_readFile", args: {} },
      { type: "tool-result", toolCallId: "id", toolName: "fs_readFile", result: "result" },
      { type: "step-finish" }, { type: "finish", finishReason: "stop" }
    ])).mockImplementationOnce(() => streamOf([
      { type: "text-delta", textDelta: "已读取并检查。" }, { type: "finish", finishReason: "stop" }
    ]));
    const { orchestrator, broadcast } = setup();
    await orchestrator.executeTask("t", "需求", "/tmp", "coder", selected);
    expect(state.stream).toHaveBeenCalledTimes(2);
    expect(state.stream.mock.calls[1][0].messages.at(-1).role).toBe("tool");
    expect(JSON.stringify(broadcast.mock.calls)).not.toContain("达到模型限制");
  });

  it("仅查阅本地文件又提出重复问题时，允许一次安全的实际交付尝试", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-read-")); tempDirs.push(dir);
    state.stream.mockImplementationOnce((params) => {
      params.onRoute({ endpointId: "p", logicalModelId: "p", toolEventsObservable: true });
      return streamOf([
        { type: "tool-call", toolCallId: "r", toolName: "fs_readFile", args: {} },
        { type: "tool-result", toolCallId: "r", toolName: "fs_readFile", result: "already checked" },
        { type: "step-finish" }, { type: "text-delta", textDelta: "是否按推荐进行修改？" },
        { type: "finish", finishReason: "stop" }
      ]);
    });
    state.stream.mockImplementationOnce(() => ({ fullStream: (async function* () {
      await fs.writeFile(path.join(dir, "component.ts"), "changed");
      yield { type: "text-delta", textDelta: "修改完成。" };
      yield { type: "finish", finishReason: "stop" };
    })() }));
    const { orchestrator } = setup();
    await orchestrator.executeTask("t", "优化项目页面", dir, "coder", selected);
    expect(state.stream).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(path.join(dir, "component.ts"), "utf8")).toBe("changed");
  });

  it("修复并复测成功后，原有下游依赖可以继续执行", async () => {
    for (const text of ["验证失败 [VERIFY_FAILED]", "已经修复了错误。", "验证成功 [VERIFY_PASSED]", "后续步骤已完成。 "]) {
      state.stream.mockImplementationOnce(() => streamOf([{ type: "text-delta", textDelta: text }, { type: "finish", finishReason: "stop" }]));
    }
    const verify = { ...node, id: "check", title: "验证", isVerificationStep: true };
    const downstream = { ...node, id: "after", title: "后续", dependsOn: ["check"] };
    const { orchestrator } = setup([verify, downstream]);
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).resolves.toBeUndefined();
    expect(state.stream).toHaveBeenCalledTimes(4);
    expect(state.stream.mock.calls[3][0].messages[0].content).toContain("验证成功 [VERIFY_PASSED]");
    expect(state.stream.mock.calls[3][0].messages[0].content).not.toContain("验证失败 [VERIFY_FAILED]");
  });

  it("指定专家也遵守需要等待用户回答的交互 Skill", async () => {
    const orchestrator = new MultiExpertDagOrchestrator({ broadcast: vi.fn(), getAllSystemTools: () => ({}) as never });
    const plan = await orchestrator.planDag("t", "【用户通过 / 显式召唤的 Skill】等待用户回答", "/tmp", "coder");
    expect(plan.nodes).toHaveLength(1);
    expect(plan.nodes[0].expertId).toBe("coder");
    expect(plan.nodes[0].instruction).toContain("禁止自行假设用户答案");
  });

  it("声称已修改但本轮实际无改动时，任务不能报告完成", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-run-")); tempDirs.push(dir);
    await fs.writeFile(path.join(dir, "app.ts"), "previous edits");
    state.stream.mockImplementation((params) => {
      params.onRoute({ endpointId: "p", logicalModelId: "p", toolEventsObservable: true });
      return streamOf([{ type: "text-delta", textDelta: "已完成全部代码修复。" }, { type: "finish", finishReason: "stop" }]);
    });
    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "请修复项目代码", dir, "coder", selected, undefined, 2)).rejects.toThrow(/未检测到本轮/);
    expect(state.stream).toHaveBeenCalledTimes(2);
  });

  it("无工具调用且无改动时，安全地继续一次并完成真实写入", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-run-")); tempDirs.push(dir);
    const file = path.join(dir, "app.ts"); await fs.writeFile(file, "before");
    state.stream.mockImplementationOnce((params) => {
      params.onRoute({ endpointId: "p", logicalModelId: "p", toolEventsObservable: true });
      return streamOf([{ type: "text-delta", textDelta: "已完成修改。" }, { type: "finish", finishReason: "stop" }]);
    });
    state.stream.mockImplementationOnce(() => ({ fullStream: (async function* () {
      await fs.writeFile(file, "after");
      yield { type: "tool-call", toolCallId: "w", toolName: "write", args: { path: "app.ts" } };
      yield { type: "tool-result", toolCallId: "w", toolName: "write", result: { status: "applied" } };
      yield { type: "step-finish" };
      yield { type: "text-delta", textDelta: "已修改文件。" }; yield { type: "finish", finishReason: "stop" };
    })() }));
    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "请修复项目代码", dir, "coder", selected)).resolves.toBeUndefined();
    expect(state.stream).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(file, "utf8")).toBe("after");
  });

  it("有工具调用但无改动时，不盲目重试可能产生副作用的操作", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-run-")); tempDirs.push(dir);
    state.stream.mockImplementation(() => streamOf([
      { type: "tool-call", toolCallId: "x", toolName: "external", args: {} },
      { type: "tool-result", toolCallId: "x", toolName: "external", result: "done" },
      { type: "step-finish" }, { type: "text-delta", textDelta: "已完成。" }, { type: "finish", finishReason: "stop" }
    ]));
    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "请修复项目代码", dir, "coder", selected)).rejects.toThrow(/未检测到本轮/);
    expect(state.stream).toHaveBeenCalledTimes(1);
  });

  it("本地 CLI 工具记录不可见时，不因无改动而重复执行", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-run-")); tempDirs.push(dir);
    state.stream.mockImplementation((params) => {
      params.onRoute({ endpointId: "cli", logicalModelId: "cli", toolEventsObservable: false });
      return streamOf([{ type: "text-delta", textDelta: "已完成。" }, { type: "finish", finishReason: "stop" }]);
    });
    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "请修复项目代码", dir, "coder", selected)).rejects.toThrow(/未检测到本轮/);
    expect(state.stream).toHaveBeenCalledTimes(1);
  });

  it("真实文件产生变化后允许进入完成流程，不把它视为功能正确性的证明", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-run-")); tempDirs.push(dir);
    await fs.writeFile(path.join(dir, "app.ts"), "before");
    state.stream.mockImplementation(() => ({ fullStream: (async function* () {
      await fs.writeFile(path.join(dir, "app.ts"), "after");
      yield { type: "text-delta", textDelta: "已修改 app.ts；尚需真实环境验证。" };
      yield { type: "finish", finishReason: "stop" };
    })() }));
    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "请修复项目代码", dir, "coder", selected)).resolves.toBeUndefined();
    expect(await fs.readFile(path.join(dir, "app.ts"), "utf8")).toBe("after");
  });

});
