import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

const state = vi.hoisted(() => ({ stream: vi.fn(), upsertDagNode: vi.fn(), sandboxMode: "workspace-write" as "read-only" | "workspace-write" | "full-access" }));
vi.mock("../db/sqlite.js", () => ({ daemonDb: { getTask: () => undefined, getBot: () => undefined, upsertDagNode: state.upsertDagNode, recordUsage: vi.fn(), recordToolCall: vi.fn() } }));
vi.mock("../experts/loader.js", () => {
  const expert = { id: "coder", name: "Coder", systemPrompt: "expert-system", allowedTools: [] as string[], verification: [] as string[], capabilities: ["code"], modelPreference: { temperature: 0, tier: "coding", preferredModelId: "m1" } };
  const auditor = { id: "expert-security-auditor", name: "Security Auditor", systemPrompt: "仅审查，不修改文件。", allowedTools: ["fs.readFile", "fs.searchCode", "git.status"], verification: [] as string[], capabilities: ["read", "git"], modelPreference: { temperature: 0.1, tier: "reasoning", preferredModelId: "m1" } };
  const map: Record<string, typeof expert> = { coder: expert, "expert-security-auditor": auditor };
  return {
    expertRegistry: {
      getExpert: (id: string) => map[id],
      listExperts: () => [expert, auditor],
      listAutoRoutableExperts: () => [],
      filterToolsForExpert: () => ({})
    },
    rankExperts: () => [{ expert, score: 1 }],
    resolveExpertCandidate: () => expert,
    hasCapability: (exp: { capabilities?: string[] }, cap: string) => Boolean(exp.capabilities?.includes("all") || exp.capabilities?.includes(cap))
  };
});
vi.mock("../model-pool/gateway.js", () => ({ modelPool: { streamWithFallback: state.stream } }));
vi.mock("../system/settings.js", () => ({ engineSettings: { get: () => ({ execution: { maxNodesPerTask: 1 }, sandbox: { mode: state.sandboxMode } }) } }));
vi.mock("../system/directives.js", () => ({ buildDirectives: () => "" }));
vi.mock("../system/bot-store.js", () => ({ loadBotPrompt: () => "" }));
vi.mock("../model-provider-runtime/global.js", () => ({ providerRegistry: { generate: vi.fn() } }));
vi.mock("../plugin-runtime/manager.js", () => ({ pluginRuntime: { skillPrompt: () => "", readSkill: () => "" } }));
vi.mock("../plugin-runtime/task-tools.js", () => ({ resolveTaskTools: () => ({ tools: {}, toolNames: [] }) }));
import { MultiExpertDagOrchestrator } from "./dag-engine.js";
import { classifyToolReceipt } from "./dependency-handoff.js";
import { WorkflowEdits } from "./workflow/revisions.js";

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
beforeEach(() => { state.stream.mockReset(); state.upsertDagNode.mockReset(); state.sandboxMode = "workspace-write"; });

describe("DAG 续跑与完成判定", () => {
  it("DAG 只向每个节点派发一次循环，依赖仅收到前一节点的交付", async () => {
    const controller = new AbortController();
    const dispatched: string[] = [];
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast: vi.fn(), getAllSystemTools: () => ({}) as never,
      runAgentLoop: async ({ taskId, node, prompt, signal, modelSelection }) => {
        expect(taskId).toBe("scoped");
        expect(signal).toBe(controller.signal);
        expect(modelSelection).toEqual(selected);
        if (node.id === "next") expect(prompt).toContain("已核对来源");
        dispatched.push(node.id);
        const finalText = node.id === "source" ? "已核对来源，结果如下。" : "最终交付内容。";
        return { fullOutput: finalText, finalText, continuedBody: "", finishReason: "stop" };
      }
    });
    vi.spyOn(orchestrator, "planDag").mockResolvedValue({ goalSummary: "test", nodes: [
      { ...node, id: "next", dependsOn: ["source"] }, { ...node, id: "source" }
    ] } as never);
    await orchestrator.executeTask("scoped", "需求", "/tmp", "coder", selected, controller.signal);
    expect(dispatched).toEqual(["source", "next"]);
    expect(state.stream).not.toHaveBeenCalled();
  });

  it.each(["interrupted", "error", "other", "custom", undefined])("循环结束原因 %s 不能放行依赖或触发二次执行", async finishReason => {
    const runAgentLoop = vi.fn(async () => ({ fullOutput: "半段", finalText: "半段", continuedBody: "", finishReason }));
    const orchestrator = new MultiExpertDagOrchestrator({ broadcast: vi.fn(), getAllSystemTools: () => ({}) as never, runAgentLoop });
    vi.spyOn(orchestrator, "planDag").mockResolvedValue({ goalSummary: "test", nodes: [
      node, { ...node, id: "next", dependsOn: [node.id] }
    ] } as never);
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).rejects.toThrow();
    expect(runAgentLoop).toHaveBeenCalledOnce();
    expect(state.stream).not.toHaveBeenCalled();
  });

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

  it.each(["failure", "scheduled"])("项目遇到不可自动修复的验证失败或手动跳过时仍执行独立步骤，不误判验证通过 %s", async kind => {
    const dispatched: string[] = [];
    let otherPrompt = "";
    const broadcast = vi.fn();
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast, getAllSystemTools: () => ({}) as never,
      registerWorkflow(taskId, _signal, round, nodes) {
        const edits = new WorkflowEdits(nodes, vi.fn(), { mode: "project", record: vi.fn() });
        if (kind === "scheduled") edits.control!.dispatch({
          taskId, round, attemptId: "c9591e3a-2314-40ef-bbd8-99290f7ee07e",
          action: "skip", nodeId: "check", expectedVersion: 0, expectedRevision: 0
        });
        return edits;
      },
      async runAgentLoop({ node, prompt }) {
        dispatched.push(node.id);
        if (node.id === "other") otherPrompt = prompt;
        // exitCode 127 (command not found) is an environment blocker, not a code fix target.
        if (node.id === "check") node.toolLedger!.push(classifyToolReceipt("pty_execCommand", "npm test", { exitCode: 127 }));
        const finalText = node.id === "check" ? "验证未通过\n[VERIFY_FAILED]" : "已核对样式。";
        return { fullOutput: finalText, finalText, continuedBody: "", finishReason: "stop" };
      }
    });
    vi.spyOn(orchestrator, "planDag").mockResolvedValue({ goalSummary: "test", nodes: [
      { ...node, id: "check", title: "验证", instruction: "运行测试", isVerificationStep: true },
      { ...node, id: "other", title: "样式", instruction: "核对样式" }
    ] } as never);
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).rejects.toThrow("未完成");
    expect(dispatched).toEqual(kind === "scheduled" ? ["other"] : ["check", "other"]);
    expect(otherPrompt).toContain(kind === "scheduled" ? "用户已跳过" : "执行失败，已自动跳过");
    expect(otherPrompt).not.toContain("[VERIFY_FAILED]");
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({
      type: "dag.node_update", nodeId: "check", status: "failed",
      ...(kind === "scheduled" ? { skippedByUser: true } : {
        autoSkipped: true, failure: expect.objectContaining({ summary: expect.stringContaining("127") })
      })
    }));
  });

  it("项目对话中验证失败可触发自动修复闭环（含前置只读 writePaths:[] 且模型省略 [VERIFY_FAILED]），不误标 autoSkipped", async () => {
    const dispatched: string[] = [];
    const broadcast = vi.fn();
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast, getAllSystemTools: () => ({}) as never,
      registerWorkflow(_taskId, _signal, _round, nodes) {
        return new WorkflowEdits(nodes, vi.fn(), { mode: "project", record: vi.fn() });
      },
      async runAgentLoop({ node }) {
        dispatched.push(node.id);
        if (node.id === "inspect") return { fullOutput: "已定位代码。", finalText: "已定位代码。", continuedBody: "", finishReason: "stop" };
        if (node.id === "check") {
          node.toolLedger!.push(classifyToolReceipt("pty_execCommand", "npm test", { exitCode: 1 }));
          // Intentionally omit literal [VERIFY_FAILED] marker.
          return { fullOutput: "单测失败：期望 2 实际 1。", finalText: "单测失败：期望 2 实际 1。", continuedBody: "", finishReason: "stop" };
        }
        if (node.id.startsWith("fix_")) {
          return { fullOutput: "已修复逻辑错误。", finalText: "已修复逻辑错误。", continuedBody: "", finishReason: "stop" };
        }
        if (node.id.startsWith("reverify")) {
          node.toolLedger!.push(classifyToolReceipt("pty_execCommand", "npm test", { exitCode: 0 }));
          return { fullOutput: "测试全部通过。\n[VERIFY_PASSED]", finalText: "测试全部通过。\n[VERIFY_PASSED]", continuedBody: "", finishReason: "stop" };
        }
        return { fullOutput: "已完成改动并通过验证。", finalText: "已完成改动并通过验证。", continuedBody: "", finishReason: "stop" };
      }
    });
    vi.spyOn(orchestrator, "planDag").mockResolvedValue({ goalSummary: "修复并验证", nodes: [
      { ...node, id: "inspect", title: "只读定位", writePaths: [], isVerificationStep: false },
      { ...node, id: "check", title: "验证", instruction: "运行测试", dependsOn: ["inspect"], isVerificationStep: true },
      { ...node, id: "report", title: "汇总", instruction: "汇总结果", dependsOn: ["check"], isVerificationStep: false }
    ] } as never);
    await expect(orchestrator.executeTask("t", "修复并验证", "/tmp", "coder", selected)).resolves.toBeUndefined();
    expect(dispatched).toEqual(["inspect", "check", expect.stringMatching(/^fix_check/), expect.stringMatching(/^reverifycheck_/), "report"]);
    expect(broadcast.mock.calls.some(([ev]) => ev?.autoSkipped === true)).toBe(false);
  });

  it("线性末步或单步失败且无其他可运行分支时，不误标为 autoSkipped", async () => {
    const broadcast = vi.fn();
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast, getAllSystemTools: () => ({}) as never,
      registerWorkflow(_taskId, _signal, _round, nodes) {
        return new WorkflowEdits(nodes, vi.fn(), { mode: "project", record: vi.fn() });
      },
      async runAgentLoop({ node }) {
        if (node.id === "step_1") return { fullOutput: "已完成实现。", finalText: "已完成实现。", continuedBody: "", finishReason: "stop" };
        return { fullOutput: "", finalText: "", continuedBody: "", finishReason: "stop" };
      }
    });
    vi.spyOn(orchestrator, "planDag").mockResolvedValue({ goalSummary: "线性任务", nodes: [
      { ...node, id: "step_1", title: "实现" },
      { ...node, id: "step_2", title: "收尾", dependsOn: ["step_1"] }
    ] } as never);
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).rejects.toThrow(/未完成节点/);
    expect(broadcast.mock.calls.some(([ev]) => ev?.nodeId === "step_2" && ev?.autoSkipped === true)).toBe(false);
  });

  it("非验证节点的终端命令退出码为 0 时，正文出现 [VERIFY_FAILED] 不会误杀节点", async () => {
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast: vi.fn(), getAllSystemTools: () => ({}) as never,
      async runAgentLoop({ node }) {
        node.toolLedger!.push(classifyToolReceipt("pty_execCommand", "git status", { exitCode: 0 }));
        const finalText = "排查结论：历史记录中曾出现\n[VERIFY_FAILED]\n现已定位根因。";
        return { fullOutput: finalText, finalText, continuedBody: "", finishReason: "stop" };
      }
    });
    vi.spyOn(orchestrator, "planDag").mockResolvedValue({ goalSummary: "排查", nodes: [
      { ...node, id: "step_1", title: "排查", isVerificationStep: false }
    ] } as never);
    await expect(orchestrator.executeTask("t", "排查历史失败原因", "/tmp", "coder", selected)).resolves.toBeUndefined();
  });

  it("修复并复测成功后，原有下游依赖可以继续执行", async () => {
    const answer = (text: string) => streamOf([
      { type: "text-delta", textDelta: text }, { type: "finish", finishReason: "stop" }
    ]);
    const check = (exitCode: number, id: string) => streamOf([
      { type: "tool-call", toolCallId: id, toolName: "pty_execCommand", args: { command: "npm test" } },
      { type: "tool-result", toolCallId: id, toolName: "pty_execCommand", result: { exitCode, output: "never forward raw stdout to downstream" } },
      { type: "step-finish" }, { type: "finish", finishReason: "tool-calls" }
    ]);
    state.stream
      .mockImplementationOnce(() => check(1, "check1"))
      .mockImplementationOnce(() => answer("验证失败\n[VERIFY_FAILED]"))
      .mockImplementationOnce(() => answer("已经修复了错误。"))
      .mockImplementationOnce(() => check(0, "check2"))
      .mockImplementationOnce(() => answer("验证成功\n[VERIFY_PASSED]"))
      .mockImplementationOnce(() => answer("后续步骤已完成。"));
    const verify = { ...node, id: "check", title: "验证", isVerificationStep: true };
    const downstream = { ...node, id: "after", title: "后续", dependsOn: ["check"] };
    const { orchestrator } = setup([verify, downstream]);
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).resolves.toBeUndefined();
    expect(state.stream).toHaveBeenCalledTimes(6);
    const handoff = state.stream.mock.calls[5][0].messages[0].content;
    expect(handoff).toContain("验证成功\n[VERIFY_PASSED]");
    expect(handoff).toContain("实际工具回执：pty_execCommand(npm)=ok");
    expect(handoff).not.toContain("验证失败");
    expect(handoff).not.toContain("never forward raw stdout");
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

  it("真实执行只读核查工具并明确给出无需修改依据时，允许以 0 文件改动正常完成（对齐 Codex）", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-nochange-")); tempDirs.push(dir);
    await fs.writeFile(path.join(dir, "app.ts"), "export const ready = true;\n");
    state.stream.mockImplementationOnce((params) => {
      params.onRoute({ endpointId: "p", logicalModelId: "p", toolEventsObservable: true });
      return streamOf([
        { type: "tool-call", toolCallId: "r1", toolName: "fs_readFile", args: { filePath: "app.ts" } },
        { type: "tool-result", toolCallId: "r1", toolName: "fs_readFile", result: { content: "export const ready = true;\n" } },
        { type: "step-finish" },
        { type: "text-delta", textDelta: "已读取 app.ts，当前代码已满足需求，本轮为只读核查结论：无需修改代码。" },
        { type: "finish", finishReason: "stop" }
      ]);
    });
    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "核对并按需修复 app.ts", dir, "coder", selected)).resolves.toBeUndefined();
    expect(state.stream).toHaveBeenCalledTimes(1);
  });

  it("未调用任何核查工具却空口声称无需修改，或写入工具失败时，仍然严格拦截", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-hallucinate-")); tempDirs.push(dir);
    await fs.writeFile(path.join(dir, "app.ts"), "export const ready = false;\n");
    state.stream.mockImplementation((params) => {
      params.onRoute({ endpointId: "p", logicalModelId: "p", toolEventsObservable: true });
      return streamOf([
        { type: "text-delta", textDelta: "已经满足需求，无需修改。" },
        { type: "finish", finishReason: "stop" }
      ]);
    });
    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t", "请修复项目代码", dir, "coder", selected)).rejects.toThrow(/未检测到本轮/);

    state.stream.mockReset();
    state.stream.mockImplementation((params) => {
      params.onRoute({ endpointId: "p", logicalModelId: "p", toolEventsObservable: true });
      return streamOf([
        { type: "tool-call", toolCallId: "r1", toolName: "fs_readFile", args: { filePath: "app.ts" } },
        { type: "tool-result", toolCallId: "r1", toolName: "fs_readFile", result: { content: "export const ready = false;\n" } },
        { type: "tool-call", toolCallId: "w1", toolName: "fs_editFile", args: { filePath: "app.ts" } },
        { type: "tool-result", toolCallId: "w1", toolName: "fs_editFile", result: { error: "permission denied" } },
        { type: "step-finish" },
        { type: "text-delta", textDelta: "经核查无需修改。" },
        { type: "finish", finishReason: "stop" }
      ]);
    });
    await expect(orchestrator.executeTask("t2", "请修复项目代码", dir, "coder", selected)).rejects.toThrow(/未检测到本轮/);
  });

  it("只读专家（如安全审计官）收到含修改词汇的任务时，不误触发无改动报错或写文件重试", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-readonly-expert-")); tempDirs.push(dir);
    await fs.writeFile(path.join(dir, "app.ts"), "export const ok = true;\n");
    state.stream.mockImplementationOnce((params) => {
      params.onRoute({ endpointId: "p", logicalModelId: "p", toolEventsObservable: true });
      return streamOf([
        { type: "tool-call", toolCallId: "r1", toolName: "fs_readFile", args: { filePath: "app.ts" } },
        { type: "tool-result", toolCallId: "r1", toolName: "fs_readFile", result: { content: "export const ok = true;\n" } },
        { type: "step-finish" },
        { type: "text-delta", textDelta: "已完成链路定位与安全审计，发现 1 处越权风险，建议由后端节点修复。\n[VERIFY_PASSED]" },
        { type: "finish", finishReason: "stop" }
      ]);
    });
    const auditNode = { ...node, expertId: "expert-security-auditor", title: "安全审计与定位" };
    const { orchestrator } = setup([auditNode]);
    await expect(
      orchestrator.executeTask("t-audit", "定位并解决项目权限代码问题", dir, "expert-security-auditor", selected)
    ).resolves.toBeUndefined();
    expect(state.stream).toHaveBeenCalledTimes(1);
  });

  it("全局沙箱为只读模式时，不要求工作区文件改动", async () => {
    state.sandboxMode = "read-only";
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-readonly-sandbox-")); tempDirs.push(dir);
    await fs.writeFile(path.join(dir, "app.ts"), "export const ok = true;\n");
    state.stream.mockImplementationOnce((params) => {
      params.onRoute({ endpointId: "p", logicalModelId: "p", toolEventsObservable: true });
      return streamOf([
        { type: "tool-call", toolCallId: "r1", toolName: "fs_readFile", args: { filePath: "app.ts" } },
        { type: "tool-result", toolCallId: "r1", toolName: "fs_readFile", result: { content: "export const ok = true;\n" } },
        { type: "step-finish" },
        { type: "text-delta", textDelta: "当前处于只读沙箱，已核查 app.ts 并给出修改方案。" },
        { type: "finish", finishReason: "stop" }
      ]);
    });
    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t-ro", "请修复项目代码", dir, "coder", selected)).resolves.toBeUndefined();
    expect(state.stream).toHaveBeenCalledTimes(1);
  });

  it("有写权限节点完成真实核查并给出有据自然语言结论（不含特定口令词）时，允许 0 改动结案；虚报已修改则继续拦截", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "delivery-grounded-report-")); tempDirs.push(dir);
    await fs.writeFile(path.join(dir, "app.ts"), "export const avatar = true;\n");
    state.stream.mockImplementationOnce((params) => {
      params.onRoute({ endpointId: "p", logicalModelId: "p", toolEventsObservable: true });
      return streamOf([
        { type: "tool-call", toolCallId: "r1", toolName: "fs_readFile", args: { filePath: "app.ts" } },
        { type: "tool-result", toolCallId: "r1", toolName: "fs_readFile", result: { content: "export const avatar = true;\n" } },
        { type: "step-finish" },
        { type: "text-delta", textDelta: "已核对 app.ts 第 1 行，本次是链路定位和安全审查，没有修改文件。[VERIFY_PASSED]" },
        { type: "finish", finishReason: "stop" }
      ]);
    });
    const { orchestrator } = setup();
    await expect(orchestrator.executeTask("t-grounded", "排查并修复项目代码", dir, "coder", selected)).resolves.toBeUndefined();
    expect(state.stream).toHaveBeenCalledTimes(1);

    state.stream.mockReset();
    state.stream.mockImplementation((params) => {
      params.onRoute({ endpointId: "p", logicalModelId: "p", toolEventsObservable: true });
      return streamOf([
        { type: "tool-call", toolCallId: "r1", toolName: "fs_readFile", args: { filePath: "app.ts" } },
        { type: "tool-result", toolCallId: "r1", toolName: "fs_readFile", result: { content: "export const avatar = true;\n" } },
        { type: "step-finish" },
        { type: "text-delta", textDelta: "已完成全部代码修复，已修改以下文件：app.ts。" },
        { type: "finish", finishReason: "stop" }
      ]);
    });
    await expect(orchestrator.executeTask("t-fake-claim", "排查并修复项目代码", dir, "coder", selected)).rejects.toThrow(/未检测到本轮/);
  });

});

describe("DAG 交接与失败条件", () => {
  it.each([
    [{ ...node, id: "A", dependsOn: ["missing"] }],
    [{ ...node, id: "A" }, { ...node, id: "A" }],
    [{ ...node, id: "A", dependsOn: ["B"] }, { ...node, id: "B", dependsOn: ["A"] }],
    [{ ...node, id: "planner" }]
  ].map((nodes) => [nodes]))("拒绝损坏的计划，不创建工作树、工具或审批请求", async (nodes) => {
    const prepareExecution = vi.fn();
    const getAllSystemTools = vi.fn();
    const reviewPlan = vi.fn();
    const broadcast = vi.fn();
    const orchestrator = new MultiExpertDagOrchestrator({ prepareExecution, getAllSystemTools, reviewPlan, broadcast });
    vi.spyOn(orchestrator, "planDag").mockResolvedValue({ goalSummary: "bad plan", nodes });
    await expect(orchestrator.executeTask("t", "需求", "/tmp")).rejects.toThrow("执行计划");
    expect(prepareExecution).not.toHaveBeenCalled();
    expect(getAllSystemTools).not.toHaveBeenCalled();
    expect(reviewPlan).not.toHaveBeenCalled();
    expect(state.stream).not.toHaveBeenCalled();
  });

  it("标记验证通过但无实际回执不能交付或唤醒依赖，不推测性派发修复", async () => {
    const verify = { ...node, id: "verify", isVerificationStep: true };
    const downstream = { ...node, id: "consumer", dependsOn: ["verify"] };
    const { orchestrator, broadcast } = setup([verify, downstream]);
    state.stream.mockImplementationOnce(() => streamOf([
      { type: "text-delta", textDelta: "声称验证通过\n[VERIFY_PASSED]" },
      { type: "finish", finishReason: "stop" }
    ]));
    await expect(orchestrator.executeTask("t", "需求", "/tmp", "coder", selected)).rejects.toThrow("没有观察到通过");
    expect(state.stream).toHaveBeenCalledTimes(1);
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ nodeId: "consumer", status: "failed", skipped: true }));
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({
      nodeId: "orchestrator-failed", failure: expect.objectContaining({ nodeId: "verify", stage: "verification" })
    }));
    expect(JSON.stringify(broadcast.mock.calls)).not.toContain("自动修复");
  });

  it("合法前向依赖按顺序执行一次，仅交接直接依赖的末轮正文和实际工具证据", async () => {
    const downstream = { ...node, id: "consumer", title: "消费", dependsOn: ["source"] };
    const unrelated = { ...node, id: "unrelated", title: "无关" };
    const source = { ...node, id: "source", title: "来源" };
    const { orchestrator } = setup([downstream, unrelated, source]);
    const answer = (text: string) => streamOf([
      { type: "text-delta", textDelta: text }, { type: "finish", finishReason: "stop" }
    ]);
    state.stream
      .mockImplementationOnce(() => answer("不得交接这个无关任务结论"))
      .mockImplementationOnce(() => streamOf([
        { type: "text-delta", textDelta: "冗余旧步骤" },
        { type: "tool-call", toolCallId: "file1", toolName: "fs_readFile", args: { filePath: "src/unit.ts" } },
        { type: "tool-result", toolCallId: "file1", toolName: "fs_readFile", result: { content: "不要交接原始源码" } },
        { type: "step-finish" }, { type: "finish", finishReason: "tool-calls" }
      ]))
      .mockImplementationOnce(() => answer("接口最终结论：" + "较长文本".repeat(1200) + "末尾备注"))
      .mockImplementationOnce(() => answer("依赖一次性完结"));
    await orchestrator.executeTask("t", "需求", "/tmp", "coder", selected);
    expect(state.stream).toHaveBeenCalledTimes(4);
    const handoff = state.stream.mock.calls[3][0].messages[0].content;
    expect(handoff).toContain("接口最终结论");
    expect(handoff).toContain("末尾备注");
    expect(handoff).toContain("fs_readFile(src/unit.ts)=ok");
    expect(handoff).not.toContain("冗余旧步骤");
    expect(handoff).not.toContain("不要交接原始源码");
    expect(handoff).not.toContain("不得交接这个无关任务结论");
    expect(handoff.length).toBeLessThan(3100);
  });

  it("规划器误给验证节点或修改节点填 writePaths: [] 时自动移除，保留终端与编辑能力", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "verify-scope-")); tempDirs.push(dir);
    const seenTools: Record<string, string[]> = {};
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast: vi.fn(),
      getAllSystemTools: () => ({}) as never,
      getExtraTools: () => ({
        "fs.readFile": { execute: vi.fn() } as never,
        "fs.editFile": { execute: vi.fn() } as never,
        "pty.execCommand": { execute: vi.fn() } as never
      }),
      runAgentLoop: async ({ node: n, tools }) => {
        seenTools[n.id] = Object.keys(tools);
        if (n.id === "step_2") {
          n.toolLedger?.push({ toolName: "pty_execCommand", target: "pnpm", status: "ok", evidence: "validation-command", checkKey: "k1" });
          return { fullOutput: "ok\n[VERIFY_PASSED]", finalText: "ok\n[VERIFY_PASSED]", continuedBody: "", finishReason: "stop" };
        }
        return { fullOutput: "已修复", finalText: "已修复", continuedBody: "", finishReason: "stop" };
      }
    });
    vi.spyOn(orchestrator, "planDag").mockResolvedValue({
      goalSummary: "修复并验证",
      nodes: [
        { ...node, id: "step_1", title: "修复权限判定逻辑", instruction: "修改代码修复 bug", writePaths: [], dependsOn: [], isVerificationStep: false },
        { ...node, id: "step_2", title: "运行真实测试与静态检查", instruction: "运行 pnpm typecheck 与 vitest", writePaths: [], dependsOn: ["step_1"], isVerificationStep: true }
      ]
    } as never);
    await expect(orchestrator.executeTask("t", "修复问题", dir, "coder", selected)).resolves.toBeUndefined();
    expect(seenTools.step_1).toContain("fs_editFile");
    expect(seenTools.step_2).toContain("pty_execCommand");
  });

  it("上游编码节点已在修改后通过验证命令时，验证节点核查源码并输出 [VERIFY_PASSED] 可直接通过", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "verify-upstream-")); tempDirs.push(dir);
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast: vi.fn(),
      getAllSystemTools: () => ({}) as never,
      runAgentLoop: async ({ node: n }) => {
        if (n.id === "step_1") {
          n.toolLedger?.push(
            { toolName: "fs_editFile", target: "src/a.ts", status: "ok", workspaceWriteApplied: true },
            { toolName: "pty_execCommand", target: "pnpm", status: "ok", evidence: "validation-command", checkKey: "tc" }
          );
          return { fullOutput: "已修改并验证通过。", finalText: "已修改并验证通过。", continuedBody: "", finishReason: "stop" };
        }
        n.toolLedger?.push({ toolName: "fs_readFile", target: "src/a.ts", status: "ok", evidence: "source-read" });
        return { fullOutput: "已复核修改内容。\n[VERIFY_PASSED]", finalText: "已复核修改内容。\n[VERIFY_PASSED]", continuedBody: "", finishReason: "stop" };
      }
    });
    vi.spyOn(orchestrator, "planDag").mockResolvedValue({
      goalSummary: "实现与复核",
      nodes: [
        { ...node, id: "step_1", title: "实现修复", dependsOn: [], isVerificationStep: false },
        { ...node, id: "step_2", title: "复核验证", dependsOn: ["step_1"], isVerificationStep: true }
      ]
    } as never);
    await expect(orchestrator.executeTask("t", "核查项目", dir, "coder", selected)).resolves.toBeUndefined();
  });

  it("验证节点具备终端工具但首次漏跑验证命令时，在节点内自动补齐 1 次真实检查后通过", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "verify-retry-")); tempDirs.push(dir);
    let calls = 0;
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast: vi.fn(),
      getAllSystemTools: () => ({}) as never,
      getExtraTools: () => ({
        "pty.execCommand": { execute: vi.fn() } as never
      }),
      runAgentLoop: async ({ node: n }) => {
        calls += 1;
        n.toolEventsObservable = true;
        if (calls === 1) {
          return { fullOutput: "看上去没问题。\n[VERIFY_PASSED]", finalText: "看上去没问题。\n[VERIFY_PASSED]", continuedBody: "", finishReason: "stop" };
        }
        n.toolLedger?.push({ toolName: "pty_execCommand", target: "pnpm", status: "ok", evidence: "validation-command", checkKey: "retry-tc" });
        return { fullOutput: "已补跑 pnpm typecheck 通过。\n[VERIFY_PASSED]", finalText: "已补跑 pnpm typecheck 通过。\n[VERIFY_PASSED]", continuedBody: "", finishReason: "stop" };
      }
    });
    vi.spyOn(orchestrator, "planDag").mockResolvedValue({
      goalSummary: "独立验证",
      nodes: [{ ...node, id: "verify_only", title: "运行测试与静态检查", isVerificationStep: true }]
    } as never);
    await expect(orchestrator.executeTask("t", "核查项目", dir, "coder", selected)).resolves.toBeUndefined();
    expect(calls).toBe(2);
  });
});
