import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";

const state = vi.hoisted(() => ({
  stream: vi.fn(),
  task: vi.fn(),
  turn: vi.fn(),
  planStructured: vi.fn(),
  upsertDagNode: vi.fn(),
  memories: vi.fn()
}));

vi.mock("../system/thread-memory.js", () => ({
  canReadTaskMemory: () => true,
  captureTaskRead: () => () => true
}));
vi.mock("../db/sqlite.js", () => ({
  daemonDb: {
    getTask: state.task,
    getTaskRound: state.turn,
    getBot: () => undefined,
    memoryContextCandidates: state.memories,
    upsertDagNode: state.upsertDagNode,
    recordUsage: vi.fn(),
    recordToolCall: vi.fn()
  }
}));
vi.mock("../experts/loader.js", () => ({
  expertRegistry: {
    getExpert: () => undefined,
    listExperts: () => [],
    listAutoRoutableExperts: () => [],
    filterToolsForExpert: (_expert: unknown, all: Record<string, unknown>) => all
  },
  rankExperts: () => [],
  resolveExpertCandidate: (_a: unknown, _b: unknown, _c: unknown, fallback: unknown) => fallback,
  hasCapability: () => true
}));
vi.mock("../model-pool/gateway.js", () => ({
  modelPool: {
    streamWithFallback: state.stream,
    generateStructuredWithFallback: state.planStructured
  }
}));
vi.mock("../system/settings.js", () => ({
  engineSettings: { get: () => ({ execution: { maxNodesPerTask: 2 }, personalization: { memoryEnabled: true } }) }
}));
vi.mock("../system/directives.js", () => ({ buildDirectives: () => "" }));
vi.mock("../system/bot-store.js", () => ({ loadBotPrompt: () => "" }));
vi.mock("../model-provider-runtime/global.js", () => ({ providerRegistry: { generate: vi.fn() } }));
vi.mock("../plugin-runtime/manager.js", () => ({ pluginRuntime: { skillPrompt: () => "", readSkill: () => "", skillTools: () => ({}), dynamicCoreTools: () => ({}) } }));

import { MultiExpertDagOrchestrator } from "./dag-engine.js";

function streamOf(parts: Array<Record<string, unknown>>) {
  return {
    fullStream: (async function* () {
      for (const part of parts) yield part;
    })()
  };
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
  vi.unstubAllEnvs();
});
beforeEach(() => {
  // 本文件验证单主循环路径：显式关闭多节点 DAG 规划，避免每轮先调用规划模型。
  vi.stubEnv("MYAGENT_ORCHESTRATOR_MODE", "single");
  state.stream.mockReset();
  state.task.mockReset();
  state.turn.mockReset();
  state.planStructured.mockReset();
  state.upsertDagNode.mockReset();
  state.memories.mockReset().mockReturnValue([]);
});

describe("Codex 对标单主循环执行引擎", () => {
  it("显式 single 模式直接进入单主循环，不调用盲拆 generateStructuredWithFallback", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-loop-"));
    tempDirs.push(dir);
    await fs.writeFile(path.join(dir, "app.ts"), "export const v = 1;\n");

    const completedRecords: Array<{ status: string; assistantOutput: string; toolSummary?: string }> = [];
    state.stream.mockImplementationOnce(async (params) => {
      params.onRoute?.({ endpointId: "ep1", logicalModelId: "m1", toolEventsObservable: true });
      await fs.writeFile(path.join(dir, "app.ts"), "export const v = 2;\n");
      return streamOf([
        { type: "tool-call", toolCallId: "t1", toolName: "fs_editFile", args: { filePath: "app.ts" } },
        { type: "tool-result", toolCallId: "t1", toolName: "fs_editFile", result: { status: "applied" } },
        { type: "step-finish" },
        { type: "finish", finishReason: "tool-calls" }
      ]);
    }).mockImplementationOnce(() =>
      streamOf([
        { type: "text-delta", textDelta: "已将 app.ts 中的 v 更新为 2。" },
        { type: "finish", finishReason: "stop" }
      ])
    );

    const broadcast = vi.fn();
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast,
      getAllSystemTools: () => ({ "fs.readFile": {}, "fs.editFile": {} }) as never,
      onTurnCompleted: (rec) => completedRecords.push(rec)
    });

    // streamWithFallback 是同步返回对象，包一层同步返回
    state.stream.mockReset();
    state.stream
      .mockImplementationOnce((params) => {
        params.onRoute?.({ endpointId: "ep1", logicalModelId: "m1", toolEventsObservable: true });
        return {
          fullStream: (async function* () {
            await fs.writeFile(path.join(dir, "app.ts"), "export const v = 2;\n");
            yield { type: "tool-call", toolCallId: "t1", toolName: "fs_editFile", args: { filePath: "app.ts" } };
            yield { type: "tool-result", toolCallId: "t1", toolName: "fs_editFile", result: { status: "applied" } };
            yield { type: "step-finish" };
            yield { type: "finish", finishReason: "tool-calls" };
          })()
        };
      })
      .mockImplementationOnce(() =>
        streamOf([
          { type: "text-delta", textDelta: "已将 app.ts 中的 v 更新为 2。" },
          { type: "finish", finishReason: "stop" }
        ])
      );

    const res = await orchestrator.executeTask("task_1", "修改项目代码把 v 改成 2", dir);
    expect(res).toBeUndefined();
    expect(state.planStructured).not.toHaveBeenCalled();
    expect(completedRecords).toHaveLength(1);
    expect(completedRecords[0].status).toBe("completed");
    expect(completedRecords[0].toolSummary).toContain("fs.editFile(app.ts)");
  });

  it.each(["denied", "rejected"])("写入受阻时终止当前尝试并保留同一步的其他文件结果 (%s)", async status => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "ocira-denied-"));
    tempDirs.push(dir);
    const broadcast = vi.fn();
    const onTurnCompleted = vi.fn();
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast, onTurnCompleted, deferFinalAnswer: true,
      getAllSystemTools: () => ({ "fs.writeAsset": {}, "fs.writeFile": {} }) as never
    });
    state.stream.mockImplementationOnce(params => {
      params.onRoute?.({ endpointId: "ep1", logicalModelId: "m1", toolEventsObservable: true });
      return { fullStream: (async function* () {
        yield { type: "tool-call", toolCallId: "art", toolName: "fs_writeAsset", args: { filePath: "dialog.svg" } };
        yield { type: "tool-call", toolCallId: "note", toolName: "fs_writeFile", args: { filePath: "note.md" } };
        yield { type: "tool-result", toolCallId: "art", toolName: "fs_writeAsset", result: { status, code: "POLICY_DENIED" } };
        await fs.writeFile(path.join(dir, "note.md"), "draft");
        yield { type: "tool-result", toolCallId: "note", toolName: "fs_writeFile", result: { status: "applied" } };
        yield { type: "step-finish" };
        yield { type: "text-delta", textDelta: "已全部交付" };
        yield { type: "finish", finishReason: "stop" };
      })() };
    });
    await expect(orchestrator.executeTask("blocked", "检查弹窗方案", dir)).rejects.toThrow();
    expect(state.stream).toHaveBeenCalledOnce();
    expect(onTurnCompleted).toHaveBeenCalledWith(expect.objectContaining({ status: "failed" }));
    expect(await fs.readFile(path.join(dir, "note.md"), "utf8")).toBe("draft");
    expect(broadcast.mock.calls.some(([e]) => e.type === "task.final_answer")).toBe(false);
  });

  it("模型主动调用 user.ask 时安全暂停为 waiting_input，不触发无文件改动报错", async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), "codex-ask-"));
    tempDirs.push(dir);
    await fs.writeFile(path.join(dir, "app.ts"), "export const v = 1;\n");

    state.stream
      .mockImplementationOnce((params) => {
        params.onRoute?.({ endpointId: "ep1", logicalModelId: "m1", toolEventsObservable: true });
        return {
          fullStream: (async function* () {
            const askTool = params.tools.user_ask;
            const result = await askTool.execute({
              summary: "已检查 app.ts",
              questions: [{ id: "Q1", question: "是否需要保留旧字段？", options: ["保留", "移除"], recommendation: "推荐保留以兼容老数据" }]
            });
            yield { type: "tool-call", toolCallId: "ask1", toolName: "user_ask", args: {} };
            yield { type: "tool-result", toolCallId: "ask1", toolName: "user_ask", result };
            yield { type: "step-finish" };
            yield { type: "finish", finishReason: "tool-calls" };
          })()
        };
      })
      .mockImplementationOnce(() =>
        streamOf([
          { type: "text-delta", textDelta: "Q1: 是否需要保留旧字段？推荐保留以兼容老数据。" },
          { type: "finish", finishReason: "stop" }
        ])
      );

    const onTurnCompleted = vi.fn();
    const orchestrator = new MultiExpertDagOrchestrator({
      onTurnCompleted,
      broadcast: vi.fn(),
      getAllSystemTools: () => ({ "fs.readFile": {} }) as never
    });

    const outcome = await orchestrator.executeTask("task_ask", "修改项目代码", dir);
    expect(outcome).toBe("waiting_input");
    expect(state.stream).toHaveBeenCalledTimes(1);
    expect(onTurnCompleted.mock.calls[0][0]).toMatchObject({
      taskId: "task_ask", status: "waiting_input",
      input: { round: 1, requestId: expect.any(String), sections: [{ summary: "已检查 app.ts",
        questions: [{ id: "Q1", options: ["保留", "移除"], recommendation: "推荐保留以兼容老数据" }] }] }
    });
  });

  it("工具步之间拉取实时引导（steer）消息，无损注入同一推理上下文", async () => {
    const steering = ["另外把默认值也改成 true"];
    state.stream
      .mockImplementationOnce((params) => {
        params.onRoute?.({ endpointId: "ep1", logicalModelId: "m1", toolEventsObservable: true });
        return streamOf([
          { type: "tool-call", toolCallId: "r1", toolName: "fs.readFile", args: { filePath: "a.ts" } },
          { type: "tool-result", toolCallId: "r1", toolName: "fs.readFile", result: { content: "x" } },
          { type: "step-finish" },
          { type: "finish", finishReason: "tool-calls" }
        ]);
      })
      .mockImplementationOnce(() =>
        streamOf([
          { type: "text-delta", textDelta: "已按实时引导把默认值一并调整。" },
          { type: "finish", finishReason: "stop" }
        ])
      );

    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast: vi.fn(),
      getAllSystemTools: () => ({ "fs.readFile": {} }) as never,
      consumeSteeringMessages: () => steering.splice(0, steering.length)
    });

    await orchestrator.executeTask("task_steer", "检查配置", "/tmp");
    expect(state.stream).toHaveBeenCalledTimes(2);
    const secondMessages = state.stream.mock.calls[1][0].messages as Array<{ role: string; content: unknown }>;
    expect(secondMessages.at(-1)?.role).toBe("user");
    expect(String(secondMessages.at(-1)?.content)).toContain("另外把默认值也改成 true");
  });

  it("默认 Auto 对齐 Codex 单回合端到端主循环不盲拆 DAG；显式 dag 或 plan 模式才调用结构化多节点规划", async () => {
    vi.stubEnv("MYAGENT_ORCHESTRATOR_MODE", "");
    state.planStructured.mockResolvedValue({
      object: {
        goalSummary: "拆成两个独立子任务",
        nodes: [
          {
            id: "step_1",
            title: "任务一",
            expertId: "general-assistant",
            instruction: "处理第一件事",
            dependsOn: [],
            isVerificationStep: false
          },
          {
            id: "step_2",
            title: "任务二",
            expertId: "general-assistant",
            instruction: "处理第二件事",
            dependsOn: [],
            isVerificationStep: false
          }
        ]
      }
    });
    const orchestrator = new MultiExpertDagOrchestrator({
      broadcast: vi.fn(),
      getAllSystemTools: () => ({}) as never
    });

    // 默认 Auto 走 Codex 单主循环，避免在读取代码前盲拆多节点。
    const autoPlan = await orchestrator.planDag("task_auto", "请处理两件事", "/tmp");
    expect(state.planStructured).not.toHaveBeenCalled();
    expect(autoPlan.nodes).toHaveLength(1);

    // 显式开启 Plan 模式（turnMode="plan"）或 MYAGENT_ORCHESTRATOR_MODE="dag" 时走结构化规划。
    state.turn.mockReturnValue({ rawPrompt: "请处理两件事", turnMode: "plan" });
    const planned = await orchestrator.planDag("task_dag", "请处理两件事", "/tmp");
    expect(state.planStructured).toHaveBeenCalledTimes(1);
    expect(planned.nodes).toHaveLength(2);
  });
});

describe("自动路由与依赖调度", () => {
  beforeEach(() => vi.stubEnv("MYAGENT_ORCHESTRATOR_MODE", ""));
  const noop = () => ({}) as never;
  const node = (id: string, dependsOn: string[] = []) => ({
    id, title: id, dependsOn, expertId: "general-assistant", instruction: "work " + id, isVerificationStep: false
  });
  const answer = (text: string) => streamOf([
    { type: "text-delta", textDelta: text },
    { type: "finish", finishReason: "stop" }
  ]);

  it("按真实本轮输入直达执行，短结论不重试，进度由事件产生，不泄露思考正文", async () => {
    const broadcast = vi.fn();
    const completed = vi.fn();
    const engine = new MultiExpertDagOrchestrator({ broadcast, getAllSystemTools: noop, onTurnCompleted: completed });
    state.turn.mockReturnValue({ rawPrompt: "解释这段代码" });
    const result = "首先，建议使用紧凑视图。若要撤销，请用快捷键 Esc。";
    state.stream.mockImplementation((params) => {
      params.onRoute({ endpointId: "p", logicalModelId: "p", toolEventsObservable: true });
      return { fullStream: (async function* () {
        yield { type: "reasoning", textDelta: "fixture-private-a" };
        yield { type: "text-delta", textDelta: "<thi" };
        yield { type: "text-delta", textDelta: "nk>fixture-private-b</think>" + result };
        // No waiting for a timer or stream termination for the first visible text.
        expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ chunkKind: "text", outputChunk: result }));
        yield { type: "finish", finishReason: "stop" };
      })() };
    });
    await engine.executeTask("t", "【对话历史】重构所有模块\n【本轮新指令】解释这段代码", "/tmp", undefined, undefined, undefined, 2);
    expect(state.planStructured).not.toHaveBeenCalled();
    expect(state.stream).toHaveBeenCalledTimes(1);
    expect(state.stream.mock.calls[0][0].tools).not.toHaveProperty("plan_update");
    const events = broadcast.mock.calls.map(([event]) => event);
    expect(events.filter((ev) => ev.thinkingChunk)).toHaveLength(1);
    expect(events.some((ev) => ev.nodeId === "r2_planner")).toBe(false);
    expect(events.some((ev) => ev.type === "dag.plan_created")).toBe(true);
    expect(JSON.stringify([events, completed.mock.calls])).not.toContain("fixture-private");
    expect(completed).toHaveBeenCalledWith(expect.objectContaining({ assistantOutput: result }));
    // 最终答案：单独一次终态事件下发（客户端替换而非追加），流式增量仍只有一份
    const answers = events.filter((ev) => ev.type === "task.final_answer");
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({ taskId: "t", round: 2, status: "completed", finalAnswer: result });
    expect(JSON.stringify(events).split(result).length - 1).toBe(2);
    expect(String(answers[0].finalAnswer)).not.toMatch(/step_|dag\.node_update|node_update|\[启动节点/);
    // 节点提示词携带最终答复契约（结论先行 / 不外泄编排元信息）
    expect(String(state.stream.mock.calls[0][0].messages[0].content)).toContain("【最终答复】");
  });

  it("验收前缀和负向限制不会把纯文本单步问题变成一次结构化规划", async () => {
    const prompt = "项目验收 P095。这是纯文本算术题，只用一行中文告诉我 31 加 16 的结果，最后写 P095 完。不要查看或修改文件，不要运行命令或工具。";
    state.turn.mockReturnValue({ rawPrompt: prompt, autoWorkflow: true });
    const broadcast = vi.fn();
    const engine = new MultiExpertDagOrchestrator({ broadcast, getAllSystemTools: noop });
    state.stream.mockImplementation(() => answer("结果是 47，P095 完。"));
    await engine.executeTask("text", prompt, "/tmp");
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({
      type: "task.final_answer", status: "completed", finalAnswer: "结果是 47，P095 完。"
    }));
    expect(state.planStructured).not.toHaveBeenCalled();
    expect(state.stream).toHaveBeenCalledTimes(1);
    expect(Object.keys(state.stream.mock.calls[0][0].tools ?? {})).toEqual([]);
    expect(JSON.stringify(state.stream.mock.calls[0][0].messages)).not.toContain("ocira:next");
    expect(broadcast).toHaveBeenCalledWith(expect.objectContaining({ type: "dag.plan_created", source: "direct" }));
  });

  it("简单请求也不能跳过计划审批、工具门和不可信事件规划", async () => {
    const reviewPlan = vi.fn(async () => ({ approved: false, feedback: "范围待确认" }));
    const prepareExecution = vi.fn();
    const getAllSystemTools = vi.fn(noop);
    const engine = new MultiExpertDagOrchestrator({ broadcast: vi.fn(), getAllSystemTools, reviewPlan, prepareExecution });
    state.planStructured.mockResolvedValue({ object: { goalSummary: "look", nodes: [node("read")] } });
    for (const flags of [{ requirePlanApproval: 1 }, { untrustedEvent: 1 }, { groupId: "g" }]) {
      state.task.mockReturnValue(flags);
      await expect(engine.executeTask("t", "解释这段代码", "/tmp")).rejects.toThrow(/范围待确认/);
    }
    expect(reviewPlan).toHaveBeenCalledTimes(3);
    expect(state.planStructured).toHaveBeenCalledTimes(3);
    expect(prepareExecution).not.toHaveBeenCalled();
    expect(getAllSystemTools).not.toHaveBeenCalled();
    expect(state.stream).not.toHaveBeenCalled();
  });

  it("执行时从原项目召回记忆，单次查库；记忆不会进入模型生成的计划参数", async () => {
    const engine = new MultiExpertDagOrchestrator({ broadcast: vi.fn(), getAllSystemTools: noop });
    const projectPath = path.resolve("/tmp/project-root");
    state.task.mockReturnValue({ workspacePath: projectPath });
    state.turn.mockReturnValue({ rawPrompt: "解释 pnpm 用法" });
    state.memories.mockReturnValue([{ id: "m", scope: "project", projectPath, botId: null,
      content: "当前项目采用 pnpm", source: "automatic", pinned: false, updatedAt: 1 }]);
    state.stream.mockImplementation(() => answer("使用项目锁文件。"));
    await engine.executeTask("t", "解释 pnpm 用法", "/tmp/isolated-worktree");
    expect(state.memories).toHaveBeenCalledOnce();
    expect(state.memories).toHaveBeenCalledWith(projectPath, undefined, { projectOnly: false, query: "解释 pnpm 用法" });
    expect(state.stream.mock.calls[0][0].contextSources).toEqual([{ kind: "memory", block: expect.objectContaining({ scope: "project" }), text: expect.stringContaining("当前项目采用 pnpm"), assertActive: expect.any(Function), refresh: expect.any(Function) }]);
    expect(state.stream.mock.calls[0][0].system).not.toContain("当前项目采用 pnpm");
    expect(JSON.stringify(state.stream.mock.calls[0][0].messages)).not.toContain("当前项目采用 pnpm");
    expect(JSON.stringify(state.upsertDagNode.mock.calls)).not.toContain("当前项目采用 pnpm");
  });

  it("按认领内容独立召回项目规则和相关记忆，不继承父级私有资料、历史入口或越权工具", async () => {
    vi.stubEnv("MYAGENT_ORCHESTRATOR_MODE", "single");
    const projectPath = path.resolve("/tmp/project-root");
    const rawPrompt = "请并行派发子任务，只读检查。";
    state.task.mockReturnValue({ workspacePath: projectPath });
    state.turn.mockReturnValue({ rawPrompt });
    const shared = { scope: "project", projectPath, botId: null, updatedAt: 1 };
    state.memories.mockReturnValue([
      { ...shared, id: "g", scope: "global", projectPath: null, content: "PARENT_GLOBAL", source: "manual", pinned: true },
      { ...shared, id: "p", content: "项目规则：保留现有 API 设计", source: "manual", pinned: true },
      { ...shared, id: "v", content: "vitest 只测试 src 目录", source: "automatic", pinned: false },
      { ...shared, id: "b", scope: "bot", botId: "alien", projectPath: null, content: "BOT_PRIVATE", source: "manual", pinned: true }
    ]);
    state.stream.mockImplementation(() => answer("本次已完成静态检查，没有改动文件。"));
    const engine = new MultiExpertDagOrchestrator({
      broadcast: vi.fn(),
      getAllSystemTools: () => ({ "fs.writeFile": {}, "fs.readFile": {}, "pty.execCommand": {} } as never),
      getExtraTools: () => ({ "history.readRound": {} } as never),
      getProjectGuidance: (_id, _round, cwd) => [{ kind: "project-policy", origin: "agents", text: "Rules in " + cwd }],
      runAgentLoop: async input => {
        const tools = input.tools as Record<string, any>;
        expect(input.prompt).toContain("PARENT_ATTACHMENT");
        expect(input.allowWrite).toBe(false);
        expect(tools.history_readRound).toBeDefined();
        expect(JSON.stringify(input.contextSources)).toContain("PARENT_GLOBAL");
        expect(JSON.stringify(input.contextSources)).toContain("Rules in /tmp/isolated-worktree");
        await expect(tools.agent_create.execute({ name: "越权", role: "worker", systemPrompt: "复核实现",
          capabilities: ["read", "code", "terminal"] }, { toolCallId: "forbidden" })).resolves.toHaveProperty("error");
        const agent = await tools.agent_create.execute({ name: "审查", role: "worker", systemPrompt: "复核实现",
          capabilities: ["read"] }, { toolCallId: "create" });
        const task = await tools.agent_publishTask.execute({ title: "vitest", instruction: "核对 vitest",
          assigneeAgentId: agent.agentId }, { toolCallId: "publish" });
        await tools.agent_waitTasks.execute({ taskIds: [task.boardTaskId] }, { toolCallId: "wait" });
        const text = "检查结果已经汇总，并未执行修改。";
        return { fullOutput: text, finalText: text, continuedBody: "", finishReason: "stop" };
      }
    });
    await engine.executeTask("t", rawPrompt, "/tmp/isolated-worktree", undefined, undefined, undefined, 1, [],
      async () => ({ promptPrefix: "PARENT_ATTACHMENT" }));
    expect(state.memories).toHaveBeenCalledTimes(2);
    expect(state.memories).toHaveBeenLastCalledWith(projectPath, undefined, { projectOnly: true, query: "vitest\n核对 vitest" });
    expect(state.stream).toHaveBeenCalledOnce();
    const child = state.stream.mock.calls[0][0];
    expect(child.contextSources).toEqual([
      { kind: "project-policy", text: expect.stringContaining("保留现有 API 设计"), assertActive: expect.any(Function), refresh: expect.any(Function) },
      { kind: "memory", block: expect.objectContaining({ scope: "project" }), text: expect.stringContaining("vitest 只测试 src 目录"), assertActive: expect.any(Function), refresh: expect.any(Function) },
      { kind: "project-policy", origin: "agents", text: "Rules in /tmp/isolated-worktree" }
    ]);
    expect(child.allowWrite).toBe(false);
    expect(child.tools).toHaveProperty("fs_readFile");
    for (const name of ["fs_writeFile", "history_readRound", "pty_execCommand"]) expect(child.tools).not.toHaveProperty(name);
    expect(JSON.stringify(child)).not.toMatch(/PARENT_ATTACHMENT|PARENT_GLOBAL|BOT_PRIVATE|\[object Object\]/);
  });

  it("真正的开场白只提醒一次，不能无限重放，也不能误报完成", async () => {
    const engine = new MultiExpertDagOrchestrator({ broadcast: vi.fn(), getAllSystemTools: noop });
    state.stream.mockImplementation((params) => {
      params.onRoute({ endpointId: "p", logicalModelId: "p", toolEventsObservable: true });
      return answer("我先检查文件。");
    });
    await expect(engine.executeTask("t", "解释这段代码", "/tmp")).rejects.toThrow(/开场白/);
    expect(state.stream).toHaveBeenCalledTimes(2);
  });

  it("只等直接依赖：A 完成便释放 C，不等无关 B；B 完成前整轮不结束", async () => {
    vi.stubEnv("MYAGENT_ORCHESTRATOR_MODE", "dag");
    const broadcast = vi.fn();
    const engine = new MultiExpertDagOrchestrator({ broadcast, getAllSystemTools: noop });
    state.planStructured.mockResolvedValue({ object: { goalSummary: "parallel", nodes: [node("A"), node("B"), node("C", ["A"])] } });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let finished = false;
    const started: string[] = [];
    state.stream.mockImplementation(({ messages }) => {
      const id = /【当前子任务目标】([ABC])/u.exec(messages[0].content)?.[1] ?? "";
      started.push(id);
      if (id === "C") expect(messages[0].content).toContain("done A");
      if (id !== "B") return answer("done " + id);
      return { fullStream: (async function* () {
        await gate;
        yield { type: "text-delta", textDelta: "done B" };
        yield { type: "finish", finishReason: "stop" };
      })() };
    });
    const task = engine.executeTask("t", "检查三个模块并行执行", "/tmp").then(() => { finished = true; });
    try {
      await vi.waitFor(() => expect(started).toEqual(["A", "B", "C"]));
      expect(finished).toBe(false);
    } finally { release(); }
    await task;
    expect(finished).toBe(true);
    // 多节点只收口一份答案：取收口节点（C），不拼接 A/B 的节点输出
    const events = broadcast.mock.calls.map(([event]) => event);
    const answers = events.filter((ev) => ev.type === "task.final_answer");
    expect(answers).toHaveLength(1);
    expect(answers[0].finalAnswer).toBe("done C");
    expect(answers[0].finalAnswer).not.toContain("done A");
  });
});
